import crypto from 'node:crypto';
import { HttpError } from './errors.js';

/**
 * In-process fixed-window rate limiter (bonus feature).
 *
 * Buckets are keyed by group + caller identity (bearer token digest when
 * present, otherwise client IP). Limits are intentionally generous by default
 * because the evaluation simulator polls offers and sends location pings at
 * high rate; lower them through env vars to demonstrate throttling.
 */
export function createRateLimitHook(config) {
  if (!config.rateLimitEnabled) return async () => {};
  const buckets = new Map();
  const windowMs = config.rateLimitWindowMs;

  function classify(request) {
    const path = request.url.split('?')[0];
    const method = request.method.toUpperCase();
    const limits = config.rateLimits;

    if (path === '/api/payments/webhook') return { group: 'webhook', limit: limits.webhook };
    if (path.startsWith('/api/auth/')) return { group: 'auth', limit: limits.auth };
    if (path.startsWith('/api/eval/')) return { group: 'eval', limit: limits.eval };
    if (/^\/api\/riders\/[^/]+\/location$/.test(path) && method === 'POST') {
      return { group: 'riders:location', limit: limits.location };
    }
    if (/^\/api\/riders\/[^/]+\/offers$/.test(path) && method === 'GET') {
      return { group: 'riders:offers', limit: limits.offers };
    }
    if (path === '/api/orders' && method === 'POST') return { group: 'orders:create', limit: limits.orders };
    if (/^\/api\/orders\/[^/]+\/status$/.test(path) && method === 'POST') {
      return { group: 'orders:status', limit: limits.status };
    }
    if (path === '/api/support/ask' && method === 'POST') return { group: 'support:ask', limit: limits.support };
    return { group: 'api', limit: limits.general };
  }

  function callerKey(request) {
    const authHeader = request.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.length > 0) {
      return `t:${crypto.createHash('sha256').update(authHeader).digest('base64url').slice(0, 22)}`;
    }
    return `ip:${request.ip || 'unknown'}`;
  }

  function cleanup(now) {
    if (buckets.size < 20_000) return;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }

  return async function rateLimitHook(request, reply) {
    if (request.method === 'OPTIONS') return;
    const path = request.url.split('?')[0];
    // Health checks and docs should never be throttled.
    if (path === '/api/health' || path === '/' || path === '/docs' || path.startsWith('/docs/') || path === '/openapi.json') {
      return;
    }

    const now = Date.now();
    const { group, limit } = classify(request);
    const key = `${group}:${callerKey(request)}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    const remaining = Math.max(0, limit - bucket.count);
    reply.header('X-RateLimit-Limit', String(limit));
    reply.header('X-RateLimit-Remaining', String(remaining));
    reply.header('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      throw new HttpError(
        429,
        'RATE_LIMITED',
        'Too many requests. Slow down and retry after the reset window.',
        { retry_after_seconds: retryAfterSeconds, limit, window_ms: windowMs },
        { 'Retry-After': String(retryAfterSeconds) },
      );
    }
    cleanup(now);
  };
}
