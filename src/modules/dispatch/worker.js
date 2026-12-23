/**
 * Dispatch worker: drains the durable queue with a configurable number of
 * concurrent loops. In this deployable it runs in the same process as the API,
 * but it is completely decoupled from HTTP requests (jobs are only enqueued
 * inside request transactions; no matching/offering happens in a handler).
 */
export class DispatchWorker {
  constructor({ config, queue, handlers = new Map(), logger = console }) {
    this.config = config;
    this.queue = queue;
    this.handlers = handlers;
    this.logger = logger;
    this.running = false;
    this.loops = [];
    this.processed = 0;
    this.failed = 0;
    this.recentErrors = [];
  }

  register(kind, handler) {
    this.handlers.set(kind, handler);
  }

  async start() {
    if (this.running) return;
    this.running = true;
    try {
      const recovered = await this.queue.recoverStale();
      if (recovered > 0) this._log('info', 'recovered_stale_jobs', { recovered });
    } catch (err) {
      this._log('error', 'recover_stale_failed', { error: err.message });
    }
    for (let i = 0; i < this.config.workerConcurrency; i += 1) {
      this.loops.push(this._loop(i));
    }
    this.queue.wakeAll();
  }

  async stop() {
    this.running = false;
    this.queue.wakeAll();
    await Promise.allSettled(this.loops);
    this.loops = [];
  }

  _waitForWork(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.queue.emitter.removeListener('wake', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.queue.emitter.once('wake', finish);
    });
  }

  async _loop(workerIndex) {
    while (this.running) {
      try {
        const job = await this.queue.claim();
        if (!job) {
          await this._waitForWork(this.config.workerPollMs);
          continue;
        }
        await this._process(job);
      } catch (err) {
        this._log('error', 'worker_loop_error', { workerIndex, error: err.message });
        await this._waitForWork(this.config.workerPollMs);
      }
    }
  }

  async _process(job) {
    const handler = this.handlers.get(job.kind);
    if (!handler) {
      this._log('warn', 'unknown_job_kind', { kind: job.kind, jobId: job.id });
      await this.queue.complete(job.id);
      return;
    }
    try {
      const result = (await handler(job.payload, job)) || {};
      if (result.retryAfterMs !== undefined && result.retryAfterMs !== null) {
        await this.queue.reschedule(job.id, result.retryAfterMs, {
          resetAttempts: result.resetAttempts !== false,
        });
      } else {
        await this.queue.complete(job.id);
      }
      this.processed += 1;
    } catch (err) {
      this.failed += 1;
      const errorRecord = {
        at: new Date().toISOString(),
        jobId: job.id,
        kind: job.kind,
        attempts: job.attempts,
        error: String(err?.message || err),
      };
      this.recentErrors.push(errorRecord);
      if (this.recentErrors.length > 20) this.recentErrors.shift();
      this._log('error', 'job_failed', errorRecord);
      await this.queue.fail(job, err);
    }
  }

  _log(level, msg, fields = {}) {
    if (!this.logger || this.config.logLevel === 'silent') return;
    const line = JSON.stringify({ level, msg, ...fields, time: new Date().toISOString() });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }
}
