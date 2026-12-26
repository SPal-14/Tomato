/**
 * Central configuration. Every value comes from the environment so the same
 * image can run locally, in CI, and on a managed platform.
 */

function toInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

function toNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';

  const jwtSecret = env.JWT_SECRET || (isProduction ? '' : 'dev-only-jwt-secret-change-me');
  const webhookSecret = env.PAYMENT_WEBHOOK_SECRET || (isProduction ? '' : 'whsec_dev_only_change_me');

  const config = {
    nodeEnv,
    isProduction,
    port: toInt(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    logLevel: env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info'),
    trustProxy: toBool(env.TRUST_PROXY, isProduction),
    // Business roles can be enabled for local demos, but public production
    // registration must not let anyone mint restaurant or rider tokens.
    allowPublicRoleRegistration: toBool(env.ALLOW_PUBLIC_ROLE_REGISTRATION, !isProduction),

    databaseUrl:
      env.DATABASE_URL ||
      `postgres://${env.PGUSER || 'postgres'}@${env.PGHOST || '127.0.0.1'}:${env.PGPORT || 55432}/${env.PGDATABASE || 'tomato'}`,
    databaseSsl: toBool(env.DATABASE_SSL, false),
    pgPoolMax: toInt(env.PG_POOL_MAX, 20),
    pgStatementTimeoutMs: toInt(env.PG_STATEMENT_TIMEOUT_MS, 15000),

    jwtSecret,
    jwtTtlSeconds: toInt(env.JWT_TTL_SECONDS, 24 * 60 * 60),

    webhookSecret,
    webhookToleranceSeconds: toInt(env.WEBHOOK_TOLERANCE_SECONDS, 300),

    enableEvalActors: toBool(env.ENABLE_EVAL_ACTORS, false),

    workerEnabled: toBool(env.WORKER_ENABLED, true),
    workerConcurrency: toInt(env.WORKER_CONCURRENCY, 4),
    // Local enqueue wakes workers immediately; this poll is the cross-instance
    // and crash-recovery fallback, so it can stay cheap while idle.
    workerPollMs: toInt(env.WORKER_POLL_MS, 500),
    workerLeaseSeconds: toInt(env.WORKER_LEASE_SECONDS, 60),
    workerMaxAttempts: toInt(env.WORKER_MAX_ATTEMPTS, 5),

    riderOfflineSeconds: toInt(env.RIDER_OFFLINE_SECONDS, 60),
    offerTimeoutSeconds: toInt(env.OFFER_TIMEOUT_SECONDS, 30),
    dispatchRadiusM: toNumber(env.DISPATCH_RADIUS_M, 5000),
    dispatchRetryMs: toInt(env.DISPATCH_RETRY_MS, 1000),
    dispatchReofferCooldownSeconds: toInt(env.DISPATCH_REOFFER_COOLDOWN_SECONDS, 120),
    dispatchInitialSurge: toBool(env.DISPATCH_INITIAL_SURGE, true),

    locationHistoryEnabled: toBool(env.LOCATION_HISTORY_ENABLED, true),

    defaultCurrency: (env.DEFAULT_CURRENCY || 'USD').toUpperCase(),
    defaultPromiseMinutes: toInt(env.DEFAULT_PROMISE_MINUTES, 45),
    defaultPrepMinutes: toInt(env.DEFAULT_PREP_MINUTES, 15),
    baseDeliveryFee: toNumber(env.BASE_DELIVERY_FEE, 2),
    defaultCityLat: toNumber(env.DEFAULT_CITY_LAT, 12.9716),
    defaultCityLng: toNumber(env.DEFAULT_CITY_LNG, 77.5946),

    rateLimitEnabled: toBool(env.RATE_LIMIT_ENABLED, true),
    rateLimitWindowMs: toInt(env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimits: {
      auth: toInt(env.RATE_LIMIT_AUTH_MAX, 120),
      eval: toInt(env.RATE_LIMIT_EVAL_MAX, 240),
      webhook: toInt(env.RATE_LIMIT_WEBHOOK_MAX, 6000),
      location: toInt(env.RATE_LIMIT_LOCATION_MAX, 240),
      offers: toInt(env.RATE_LIMIT_OFFERS_MAX, 3000),
      orders: toInt(env.RATE_LIMIT_ORDERS_MAX, 1500),
      status: toInt(env.RATE_LIMIT_STATUS_MAX, 9000),
      support: toInt(env.RATE_LIMIT_SUPPORT_MAX, 600),
      general: toInt(env.RATE_LIMIT_GENERAL_MAX, 15000),
    },

    seedAdminEmail: env.SEED_ADMIN_EMAIL || '',
    seedAdminPassword: env.SEED_ADMIN_PASSWORD || '',
    seedDemo: toBool(env.SEED_DEMO, false),
    demoPassword: env.DEMO_PASSWORD || '',

    llmApiKey: env.LLM_API_KEY || '',
    llmBaseUrl: (env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
    llmModel: env.LLM_MODEL || 'gpt-4o-mini',
    llmTimeoutMs: toInt(env.LLM_TIMEOUT_MS, 8000),
  };

  if (isProduction) {
    const missing = [];
    if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) missing.push('JWT_SECRET (>=16 chars)');
    if (!env.PAYMENT_WEBHOOK_SECRET) missing.push('PAYMENT_WEBHOOK_SECRET');
    if (!env.DATABASE_URL) missing.push('DATABASE_URL');
    if (missing.length > 0) {
      throw new Error(`Invalid production configuration. Set: ${missing.join(', ')}`);
    }
  }

  if (config.workerConcurrency < 1) config.workerConcurrency = 1;
  if (config.workerPollMs < 5) config.workerPollMs = 5;
  if (config.riderOfflineSeconds < 1) config.riderOfflineSeconds = 1;
  if (config.offerTimeoutSeconds < 1) config.offerTimeoutSeconds = 1;

  return config;
}
