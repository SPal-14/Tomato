import crypto from 'node:crypto';
import Fastify from 'fastify';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { createAuthService } from './lib/auth.js';
import { HttpError, validationError } from './lib/errors.js';
import { createRateLimitHook } from './lib/rateLimit.js';
import { openApiSpec } from './openapi.js';
import { renderDocsHtml, renderLandingHtml } from './docs.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { createOrderService } from './modules/orders/service.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { JobQueue } from './modules/dispatch/queue.js';
import { DispatchWorker } from './modules/dispatch/worker.js';
import { createDispatchService } from './modules/dispatch/service.js';
import { TrackingHub } from './modules/tracking/hub.js';
import { createTrackingService } from './modules/tracking/service.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { createSupportService } from './modules/support/service.js';
import { registerOpsRoutes, registerSupportRoutes } from './modules/ops/routes.js';
import { createOpsService } from './modules/ops/service.js';

export const APP_VERSION = '1.0.0';

export async function buildApp({ env = process.env, config: configOverride = null } = {}) {
  const config = configOverride || loadConfig(env);
  const silent = config.logLevel === 'silent';
  const log = (...args) => {
    if (!silent) console.log(...args);
  };

  const pool = createPool(config);
  await migrate(pool, { log });
  await seedDatabase(pool, config, { log });

  const quietLogger = {
    info: (line) => {
      if (!silent) console.log(line);
    },
    warn: (line) => {
      if (!silent) console.warn(line);
    },
    error: (line) => {
      if (!silent) console.error(line);
    },
  };

  const hub = new TrackingHub();
  const queue = new JobQueue({ pool, config });
  const tracking = createTrackingService({ pool, config, hub, logger: quietLogger });
  const orders = createOrderService({ pool, config, queue, tracking, logger: quietLogger });
  const dispatch = createDispatchService({ pool, config, queue, tracking, logger: quietLogger });
  const support = createSupportService({ pool, config });

  const worker = new DispatchWorker({ config, queue, logger: console });
  worker.register('dispatch_order', dispatch.handleDispatchOrder);
  worker.register('offer_timeout', dispatch.handleOfferTimeout);

  const ops = createOpsService({ pool, config, queue, hub, worker });
  const auth = createAuthService({ config });

  const app = Fastify({
    logger: silent ? false : { level: config.logLevel },
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      const candidate = Array.isArray(header) ? header[0] : header;
      if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128) return candidate;
      return crypto.randomUUID();
    },
  });

  // Preserve exact raw bytes for webhook HMAC verification and parse JSON.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    request.rawBody = body;
    if (!body || body.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      const err = new Error('Request body is not valid JSON');
      err.statusCode = 400;
      err.code = 'INVALID_JSON';
      done(err);
    }
  });

  // CORS + baseline security headers. SSE responses set their own headers.
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    reply.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Idempotency-Key, X-Signature, X-Request-Id, Accept',
    );
    reply.header(
      'Access-Control-Expose-Headers',
      'X-Request-Id, Idempotency-Replayed, Idempotent-Replayed, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Location',
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');

    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }
    return undefined;
  });

  app.addHook('onRequest', createRateLimitHook(config));

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Request-Id', String(request.id));
    return payload;
  });

  const docsHtml = renderDocsHtml();
  const landingHtml = renderLandingHtml();

  app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(landingHtml));
  app.get('/docs', async (_request, reply) => reply.type('text/html; charset=utf-8').send(docsHtml));
  app.get('/docs/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(docsHtml));
  app.get('/openapi.json', async (_request, reply) => reply.type('application/json; charset=utf-8').send(openApiSpec));

  app.get('/api/health', async () => {
    try {
      await pool.query('SELECT 1');
      const queueStats = await queue.stats();
      return {
        status: 'ok',
        db: 'ok',
        version: APP_VERSION,
        uptime_seconds: Math.round(process.uptime()),
        eval_actors_enabled: config.enableEvalActors,
        worker_running: worker.running,
        queue: queueStats,
        tracking: hub.stats(),
        time: new Date().toISOString(),
      };
    } catch (err) {
      throw new HttpError(503, 'SERVICE_UNAVAILABLE', 'Database health check failed', { reason: err.message });
    }
  });

  await registerAuthRoutes(app, { pool, config, auth });
  await registerEvalRoutes(app, { pool, config, auth });
  await registerOrderRoutes(app, { auth, orders, dispatch, pool });
  await registerRiderRoutes(app, { pool, config, auth, tracking });
  await registerPaymentRoutes(app, { pool, config, tracking });
  await registerTrackingRoutes(app, { auth, orders, tracking, hub });
  await registerSupportRoutes(app, { auth, support });
  await registerOpsRoutes(app, { auth, ops });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: {
        code: 'NOT_FOUND',
        message: `Route not found: ${request.method} ${request.url.split('?')[0]}`,
        request_id: String(request.id),
      },
    });
  });

  app.setErrorHandler((error, request, reply) => {
    let statusCode = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred';
    let details;

    if (error instanceof HttpError) {
      statusCode = error.statusCode;
      code = error.code;
      message = error.message;
      details = error.details;
    } else if (error?.validation) {
      statusCode = 400;
      code = 'VALIDATION_ERROR';
      message = 'Request validation failed';
      details = error.validation.map((v) => ({ field: v.instancePath || v.params?.missingProperty || 'body', message: v.message }));
    } else if (error?.code === 'INVALID_JSON' || error?.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      statusCode = 400;
      code = 'INVALID_JSON';
      message = 'Request body is not valid JSON';
    } else if (error?.statusCode === 413 || error?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      statusCode = 413;
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Request body is too large (limit 1 MB)';
    } else if (error?.statusCode === 415 || error?.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      statusCode = 415;
      code = 'UNSUPPORTED_MEDIA_TYPE';
      message = 'Content-Type must be application/json';
    } else if (error?.code === '23505') {
      statusCode = 409;
      code = 'CONFLICT';
      message = 'The request conflicts with an existing resource';
    } else if (error?.code === '22P02') {
      statusCode = 400;
      code = 'VALIDATION_ERROR';
      message = 'Invalid identifier or value format';
    } else if (error?.statusCode === 400) {
      statusCode = 400;
      code = 'BAD_REQUEST';
      message = error.message || 'Bad request';
    }

    if (error?.headers && typeof error.headers === 'object') {
      for (const [key, value] of Object.entries(error.headers)) reply.header(key, value);
    }
    if (statusCode >= 500) {
      request.log?.error?.({ err: error, reqId: request.id }, 'request_failed');
      if (!silent) console.error(JSON.stringify({ level: 'error', msg: 'request_failed', request_id: String(request.id), code: error?.code, error: error?.message }));
    }

    const body = {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
        request_id: String(request.id),
      },
    };
    reply.code(statusCode).send(body);
  });

  app.decorate('tomato', {
    config,
    pool,
    hub,
    queue,
    worker,
    tracking,
    orders,
    dispatch,
    support,
    ops,
    auth,
  });

  app.addHook('onReady', async () => {
    if (config.workerEnabled) {
      await worker.start();
      log('[worker] dispatch worker started');
    }
  });

  app.addHook('onClose', async () => {
    try {
      await worker.stop();
    } catch {
      // ignore shutdown errors
    }
    hub.closeAll();
    await pool.end();
  });

  // Fail fast on malformed configuration / migrations before returning.
  await app.ready();
  return app;
}
