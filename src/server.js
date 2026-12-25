import 'dotenv/config';
import { buildApp } from './app.js';

const app = await buildApp();
const { config } = app.tomato;

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    process.exit(0);
  } catch (err) {
    console.error('shutdown failed', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  await app.listen({ port: config.port, host: config.host });
  const address = app.server.address();
  const shown = typeof address === 'object' && address ? `port ${address.port}` : String(address);
  app.log.info(
    { address: shown, nodeEnv: config.nodeEnv, evalActors: config.enableEvalActors },
    'Tomato backend listening',
  );
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
