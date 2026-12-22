import 'dotenv/config';
import { loadConfig } from '../config.js';
import { createPool } from './pool.js';
import { migrate } from './migrate.js';

const config = loadConfig();
const pool = createPool(config);
try {
  const applied = await migrate(pool);
  console.log(applied.length === 0 ? '[migrate] database is up to date' : `[migrate] applied ${applied.length} migration(s)`);
} finally {
  await pool.end();
}
