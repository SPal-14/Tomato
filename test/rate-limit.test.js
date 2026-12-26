import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startTestApp, createActors } from './helpers.js';

let ctx;
let api;

before(async () => {
  ctx = await startTestApp({
    RATE_LIMIT_ENABLED: 'true',
    RATE_LIMIT_WINDOW_MS: '60000',
    RATE_LIMIT_AUTH_MAX: '3',
    RATE_LIMIT_LOCATION_MAX: '2',
    RATE_LIMIT_ORDERS_MAX: '2',
    RATE_LIMIT_EVAL_MAX: '50',
    RATE_LIMIT_GENERAL_MAX: '1000',
    RATE_LIMIT_STATUS_MAX: '1000',
    RATE_LIMIT_OFFERS_MAX: '1000',
  });
  api = ctx.api;
});

after(async () => {
  await ctx.app.close();
});

test('rate limiting: 429 with consistent error format, Retry-After and rate headers', async () => {
  // Auth bucket per IP: 3 allowed, 4th throttled.
  for (let i = 0; i < 3; i += 1) {
    const res = await api.post('/api/auth/login', { body: { email: 'nobody@example.com', password: 'wrong-password' } });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('x-ratelimit-limit'), '3');
  }
  const throttled = await api.post('/api/auth/login', { body: { email: 'nobody@example.com', password: 'wrong-password' } });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.body.error.code, 'RATE_LIMITED');
  assert.match(throttled.body.error.message, /Too many requests/);
  assert.equal(typeof throttled.body.error.request_id, 'string');
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
  assert.equal(throttled.headers.get('x-ratelimit-remaining'), '0');
  assert.ok(throttled.body.error.details.retry_after_seconds >= 1);

  // Health remains available even while the auth bucket is exhausted.
  const health = await api.get('/api/health');
  assert.equal(health.status, 200);

  const actors = await createActors(api, { riders: 3, restaurants: 1, customers: 1, rider_capacity: 2 });

  // Location bucket per rider token: 2 pings allowed, 3rd throttled.
  const rider = actors.riders[0];
  for (let i = 0; i < 2; i += 1) {
    const ping = await api.post(`/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: 12.9716 + i * 0.0001, lng: 77.5946 },
    });
    assert.equal(ping.status, 200);
  }
  const ping3 = await api.post(`/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: { lat: 12.9716, lng: 77.5946 },
  });
  assert.equal(ping3.status, 429);
  assert.equal(ping3.body.error.code, 'RATE_LIMITED');

  // A different rider has an independent bucket.
  const otherPing = await api.post(`/api/riders/${actors.riders[1].id}/location`, {
    token: actors.riders[1].token,
    body: { lat: 12.9717, lng: 77.5947 },
  });
  assert.equal(otherPing.status, 200);

  // Order creation bucket per customer token: 2 allowed, 3rd throttled.
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  for (let i = 0; i < 2; i += 1) {
    const created = await api.post('/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: { restaurant_id: restaurant.id, total: 5 + i },
    });
    assert.equal(created.status, 201);
  }
  const created3 = await api.post('/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { restaurant_id: restaurant.id, total: 7 },
  });
  assert.equal(created3.status, 429);
  assert.equal(created3.body.error.code, 'RATE_LIMITED');

  // Reads are under a separate general bucket and still work.
  const list = await api.get('/api/orders', { token: customer.token });
  assert.equal(list.status, 200);
  assert.equal(list.body.count, 2);
});
