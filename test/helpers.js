import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { haversineMeters } from '../src/lib/geo.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgres://postgres@127.0.0.1:55432/tomato_test';

export const TEST_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

export function makeTestEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    JWT_SECRET: 'test-jwt-secret-0123456789abcdef',
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    ENABLE_EVAL_ACTORS: 'true',
    WORKER_ENABLED: 'true',
    WORKER_CONCURRENCY: '4',
    WORKER_POLL_MS: '15',
    OFFER_TIMEOUT_SECONDS: '2',
    RIDER_OFFLINE_SECONDS: '3',
    DISPATCH_RETRY_MS: '60',
    DISPATCH_REOFFER_COOLDOWN_SECONDS: '30',
    DEFAULT_PROMISE_MINUTES: '45',
    LOCATION_HISTORY_ENABLED: 'true',
    RATE_LIMIT_ENABLED: 'true',
    RATE_LIMIT_AUTH_MAX: '1000',
    RATE_LIMIT_EVAL_MAX: '1000',
    RATE_LIMIT_LOCATION_MAX: '5000',
    RATE_LIMIT_OFFERS_MAX: '20000',
    RATE_LIMIT_ORDERS_MAX: '5000',
    RATE_LIMIT_STATUS_MAX: '20000',
    RATE_LIMIT_GENERAL_MAX: '30000',
    RATE_LIMIT_WEBHOOK_MAX: '20000',
    SEED_ADMIN_EMAIL: 'admin@test.local',
    SEED_ADMIN_PASSWORD: 'AdminPass!123',
    SEED_DEMO: 'false',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

export async function resetTestDatabase() {
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    await pool.query(`
      DROP TABLE IF EXISTS
        queue_jobs, payment_events, rider_location_history, rider_live_locations,
        dispatch_offers, order_status_history, orders, users, schema_migrations
      CASCADE
    `);
  } finally {
    await pool.end();
  }
}

export function createApiClient(baseUrl, defaultHeaders = {}) {
  async function request(method, path, { token, body, rawBody, headers = {} } = {}) {
    const finalHeaders = { ...defaultHeaders, ...headers };
    if (token) finalHeaders.Authorization = `Bearer ${token}`;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
    }
    const response = await fetch(baseUrl + path, { method, headers: finalHeaders, body: payload });
    const text = await response.text();
    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, body: parsed, text, headers: response.headers };
  }
  return {
    baseUrl,
    request,
    get: (path, opts) => request('GET', path, opts),
    post: (path, opts) => request('POST', path, opts),
    patch: (path, opts) => request('PATCH', path, opts),
    delete: (path, opts) => request('DELETE', path, opts),
  };
}

/** Wipe all domain data while keeping the schema and migrations intact. */
export async function resetAppData(ctx) {
  const worker = ctx.app.tomato.worker;
  const wasRunning = worker.running;
  if (wasRunning) await worker.stop();
  try {
    await ctx.pool.query(`
      TRUNCATE TABLE
        queue_jobs, payment_events, rider_location_history, rider_live_locations,
        dispatch_offers, order_status_history, orders, users
      CASCADE
    `);
  } finally {
    if (wasRunning) await worker.start();
  }
}

export async function startTestApp(envOverrides = {}) {
  await resetTestDatabase();
  const app = await buildApp({ env: makeTestEnv(envOverrides) });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { app, baseUrl, api: createApiClient(baseUrl), pool: app.tomato.pool };
}

export async function waitFor(condition, { timeoutMs = 4000, intervalMs = 20, label = 'condition' } = {}) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await condition();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function createActors(api, overrides = {}) {
  const payload = {
    riders: 3,
    restaurants: 1,
    customers: 1,
    near: { lat: 12.9716, lng: 77.5946 },
    rider_capacity: 2,
    ...overrides,
  };
  const res = await api.post('/api/eval/actors', { body: payload });
  if (res.status !== 201) throw new Error(`actors failed: ${res.status} ${res.text}`);
  return res.body;
}

export async function login(api, email, password) {
  const res = await api.post('/api/auth/login', { body: { email, password } });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status} ${res.text}`);
  return res.body.token;
}

export function signWebhook(rawBody, secret = TEST_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

export async function payOrder(api, orderId, amount, { eventId = `evt_${crypto.randomUUID()}`, secret = TEST_WEBHOOK_SECRET, timestamp } = {}) {
  const rawBody = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return api.post('/api/payments/webhook', {
    rawBody,
    headers: { 'X-Signature': signWebhook(rawBody, secret, timestamp) },
  });
}

export async function createOrder(api, customerToken, restaurantId, { key = crypto.randomUUID(), total = 20, body = {} } = {}) {
  const res = await api.post('/api/orders', {
    token: customerToken,
    headers: { 'Idempotency-Key': key },
    body: {
      restaurant_id: restaurantId,
      items: [{ name: 'Test Meal', quantity: 1, price: total }],
      delivery_address: '1 Test Street',
      ...body,
    },
  });
  if (res.status !== 201) throw new Error(`create order failed: ${res.status} ${res.text}`);
  return res.body;
}

export async function makeReadyOrder(api, { customer, restaurant, total = 20, key, body = {} }) {
  const order = await createOrder(api, customer.token, restaurant.id, { key, total, body });
  const paid = await payOrder(api, order.id, order.total);
  if (paid.status !== 200) throw new Error(`payment failed: ${paid.status} ${paid.text}`);
  const accepted = await api.post(`/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${accepted.text}`);
  const ready = await api.post(`/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'READY' },
  });
  if (ready.status !== 200) throw new Error(`ready failed: ${ready.status} ${ready.text}`);
  return ready.body;
}

/** Poll every rider's offers endpoint until one of them has an active offer. */
export async function waitForAnyOffer(api, riders, { timeoutMs = 4000, excludeOfferIds = [] } = {}) {
  return waitFor(
    async () => {
      for (const rider of riders) {
        const res = await api.get(`/api/riders/${rider.id}/offers`, { token: rider.token });
        if (res.status !== 200) continue;
        const offer = (res.body.offers || []).find((o) => !excludeOfferIds.includes(o.offer_id));
        if (offer) return { rider, offer };
      }
      return null;
    },
    { timeoutMs, label: 'an active offer' },
  );
}

export async function collectOffers(api, riders) {
  const all = [];
  for (const rider of riders) {
    const res = await api.get(`/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const offer of res.body.offers || []) all.push({ rider, offer });
  }
  return all;
}

/** Keep a set of riders online by pinging them until the returned stop() is called. */
export function keepRidersOnline(api, riders, intervalMs = 400) {
  const timer = setInterval(() => {
    for (const rider of riders) {
      api.post(`/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: rider.lat, lng: rider.lng } }).catch(() => {});
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function sortRidersByDistanceFrom(riders, point) {
  return [...riders].sort((a, b) => {
    const da = haversineMeters(a, point);
    const db = haversineMeters(b, point);
    return da - db || a.id.localeCompare(b.id);
  });
}

/**
 * Small SSE test client. Collects unnamed SSE data events and lets tests wait
 * for a matching event.
 */
export async function openSse(baseUrl, orderId, token, { queryToken = false } = {}) {
  const controller = new AbortController();
  const headers = { Accept: 'text/event-stream' };
  let url = `${baseUrl}/api/orders/${orderId}/track`;
  if (queryToken) url += `?token=${encodeURIComponent(token)}`;
  else headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) {
    const text = await response.text();
    return { response, error: { status: response.status, text } };
  }

  const events = [];
  const waiters = [];
  const decoder = new TextDecoder();
  let buffer = '';
  let ended = false;

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      const found = events.find((event, index) => index >= waiter.fromIndex && waiter.predicate(event));
      if (found) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(found);
      }
    }
  };

  const pump = (async () => {
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                events.push(JSON.parse(line.slice(6)));
              } catch {
                // ignore malformed test-side parse
              }
            }
          }
          notify();
        }
      }
    } catch {
      // aborted by close()
    } finally {
      ended = true;
    }
  })();

  function waitForEvent(predicate, { timeoutMs = 3000, fromIndex = 0 } = {}) {
    const existingIndex = events.findIndex((event, index) => index >= fromIndex && predicate(event));
    if (existingIndex !== -1) return Promise.resolve(events[existingIndex]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, fromIndex, resolve };
      waiter.timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(events.map((e) => e.type))}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  return {
    response,
    events,
    waitForEvent,
    pump,
    close() {
      controller.abort();
      return pump;
    },
  };
}
