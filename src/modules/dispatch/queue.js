import { EventEmitter } from 'node:events';
import { withTransaction } from '../../db/pool.js';

/**
 * PostgreSQL-backed durable queue.
 *
 * Enqueue can run inside the caller's transaction, so a state change (e.g.
 * READY) and its dispatch job commit atomically. Claiming uses
 * FOR UPDATE SKIP LOCKED, which allows multiple worker loops/instances.
 */
export class JobQueue {
  constructor({ pool, config }) {
    this.pool = pool;
    this.config = config;
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(100);
    this._wakeTimer = null;
  }

  scheduleWake(delayMs = 20) {
    if (this._wakeTimer) return;
    this._wakeTimer = setTimeout(() => {
      this._wakeTimer = null;
      this.emitter.emit('wake');
    }, delayMs);
    if (typeof this._wakeTimer.unref === 'function') this._wakeTimer.unref();
  }

  wakeAll() {
    this.emitter.emit('wake');
  }

  async enqueue(
    client,
    {
      kind,
      payload = {},
      runAt = null,
      priority = 0,
      dedupeKey = null,
      maxAttempts = null,
    },
  ) {
    const executor = client || this.pool;
    const result = await executor.query(
      `INSERT INTO queue_jobs (kind, payload, dedupe_key, priority, run_at, max_attempts)
       VALUES ($1, $2::jsonb, $3, $4, COALESCE($5, now()), $6)
       ON CONFLICT (dedupe_key) WHERE status = 'pending' AND dedupe_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        kind,
        JSON.stringify(payload),
        dedupeKey,
        priority,
        runAt,
        maxAttempts ?? this.config.workerMaxAttempts,
      ],
    );
    // Wake slightly in the future so a commit in the caller's transaction has
    // almost certainly completed. Polling is the correctness fallback.
    this.scheduleWake(20);
    return result.rows[0]?.id ?? null;
  }

  async claim() {
    return withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `WITH next_job AS (
           SELECT id
           FROM queue_jobs
           WHERE status = 'pending' AND run_at <= now()
           ORDER BY priority DESC, run_at ASC, id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         UPDATE queue_jobs q
         SET status = 'processing', locked_at = now(), attempts = q.attempts + 1, updated_at = now()
         FROM next_job
         WHERE q.id = next_job.id
         RETURNING q.*`,
      );
      return result.rows[0] || null;
    });
  }

  async complete(id) {
    await this.pool.query(
      `UPDATE queue_jobs SET status = 'done', locked_at = NULL, updated_at = now() WHERE id = $1`,
      [id],
    );
  }

  async reschedule(id, delayMs, { resetAttempts = true } = {}) {
    try {
      await this.pool.query(
        `UPDATE queue_jobs
         SET status = 'pending',
             run_at = now() + ($2::double precision * interval '1 millisecond'),
             locked_at = NULL,
             attempts = CASE WHEN $3 THEN 0 ELSE attempts END,
             updated_at = now()
         WHERE id = $1`,
        [id, Math.max(0, delayMs), resetAttempts],
      );
    } catch (err) {
      // Another pending job with the same dedupe key already exists. This job
      // is redundant, so close it instead of looping on a unique violation.
      if (err?.code === '23505') {
        await this.complete(id);
        return;
      }
      throw err;
    }
    this.scheduleWake(Math.min(1000, Math.max(10, delayMs)));
  }

  async fail(job, error) {
    const message = String(error?.stack || error?.message || error).slice(0, 4000);
    if (job.attempts >= job.max_attempts) {
      await this.pool.query(
        `UPDATE queue_jobs SET status = 'failed', last_error = $2, locked_at = NULL, updated_at = now() WHERE id = $1`,
        [job.id, message],
      );
      return;
    }
    const backoffMs = Math.min(30_000, 250 * 2 ** Math.max(0, job.attempts - 1));
    try {
      await this.pool.query(
        `UPDATE queue_jobs
         SET status = 'pending', run_at = now() + ($2::double precision * interval '1 millisecond'),
             locked_at = NULL, last_error = $3, updated_at = now()
         WHERE id = $1`,
        [job.id, backoffMs, message],
      );
    } catch (err) {
      if (err?.code === '23505') {
        await this.complete(job.id);
        return;
      }
      throw err;
    }
    this.scheduleWake(backoffMs);
  }

  async recoverStale() {
    const result = await this.pool.query(
      `UPDATE queue_jobs
       SET status = 'pending', locked_at = NULL, run_at = now(), updated_at = now()
       WHERE status = 'processing' AND locked_at < now() - ($1::double precision * interval '1 second')`,
      [this.config.workerLeaseSeconds],
    );
    return result.rowCount;
  }

  async stats() {
    const result = await this.pool.query(
      `SELECT status, count(*)::int AS count, min(run_at) FILTER (WHERE status = 'pending') AS oldest_pending
       FROM queue_jobs
       GROUP BY status`,
    );
    const stats = { pending: 0, processing: 0, done: 0, failed: 0, oldest_pending: null };
    for (const row of result.rows) {
      stats[row.status] = row.count;
      if (row.status === 'pending') stats.oldest_pending = row.oldest_pending;
    }
    return stats;
  }
}
