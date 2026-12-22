import pg from 'pg';

const { Pool } = pg;

export function createPool(config) {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: config.pgStatementTimeoutMs,
    ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
    application_name: 'tomato-api',
  });

  pool.on('error', (err) => {
    // Idle client errors should never crash the process.
    console.error(JSON.stringify({ level: 'error', msg: 'pg_pool_error', error: err.message }));
  });

  return pool;
}

/**
 * Run `fn` in a READ COMMITTED transaction. Row locks acquired inside `fn`
 * are the primary concurrency control for dispatch and capacity checks.
 */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors; the original error is more useful.
    }
    throw err;
  } finally {
    client.release();
  }
}
