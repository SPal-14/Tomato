import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  startTestApp,
  createActors,
  login,
  createOrder,
  payOrder,
  signWebhook,
  waitForAnyOffer,
  TEST_WEBHOOK_SECRET,
  sleep,
} from './helpers.js';

let ctx;
let api;
let adminToken;

before(async () => {
  ctx = await startTestApp({ OFFER_TIMEOUT_SECONDS: '2', RIDER_OFFLINE_SECONDS: '10' });
  api = ctx.api;
  adminToken = await login(api, 'admin@test.local', 'AdminPass!123');
});

after(async () => {
  await ctx.app.close();
});

function assertErrorShape(res, status, code) {
  assert.equal(res.status, status, `expected HTTP ${status}, got ${res.status}: ${res.text}`);
  assert.equal(res.body?.error?.code, code);
  assert.equal(typeof res.body.error.message, 'string');
  assert.equal(typeof res.body.error.request_id, 'string');
  assert.ok(res.body.error.request_id.length > 0);
  assert.equal(res.headers.get('x-request-id'), res.body.error.request_id);
}

test('health, docs, OpenAPI and consistent 404 shape', async () => {
  const health = await api.get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.db, 'ok');
  assert.equal(health.body.eval_actors_enabled, true);
  assert.equal(health.body.worker_running, true);

  const docs = await api.get('/docs');
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get('content-type'), /text\/html/);
  assert.match(docs.text, /Tomato Backend API/);
  assert.match(docs.text, /\/api\/orders\/\{id\}\/track/);
  assert.match(docs.text, /\/api\/eval\/actors/);

  const spec = await api.get('/openapi.json');
  assert.equal(spec.status, 200);
  const paths = Object.keys(spec.body.paths);
  for (const required of [
    '/api/orders',
    '/api/orders/{id}',
    '/api/orders/{id}/status',
    '/api/orders/{id}/track',
    '/api/riders/{id}/location',
    '/api/riders/{id}/offers',
    '/api/riders/{id}/offers/{offerId}/accept',
    '/api/eval/actors',
    '/api/payments/webhook',
    '/api/support/ask',
  ]) {
    assert.ok(paths.includes(required), `OpenAPI missing ${required}`);
  }
  assert.ok(spec.body.components.securitySchemes.bearerAuth);

  const missing = await api.get('/api/does-not-exist');
  assertErrorShape(missing, 404, 'NOT_FOUND');

  const root = await api.get('/');
  assert.equal(root.status, 200);
  assert.match(root.text, /Tomato Backend/);

  const preflight = await fetch(`${ctx.baseUrl}/api/orders`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
});

test('auth: register, login, validation, JWT enforcement and role guards', async () => {
  const email = `user-${crypto.randomUUID()}@example.com`;
  const register = await api.post('/api/auth/register', {
    body: { email, password: 'very-secret-password', name: 'Test User', role: 'customer' },
  });
  assert.equal(register.status, 201);
  assert.ok(register.body.token);
  assert.equal(register.body.user.email, email);
  assert.equal(register.body.user.role, 'customer');
  assert.equal(register.body.user.password_hash, undefined);

  const duplicate = await api.post('/api/auth/register', {
    body: { email, password: 'another-password-1', name: 'Dup', role: 'customer' },
  });
  assertErrorShape(duplicate, 409, 'EMAIL_TAKEN');

  const loginRes = await api.post('/api/auth/login', { body: { email, password: 'very-secret-password' } });
  assert.equal(loginRes.status, 200);
  assert.ok(loginRes.body.token);

  const badLogin = await api.post('/api/auth/login', { body: { email, password: 'wrong-password' } });
  assertErrorShape(badLogin, 401, 'INVALID_CREDENTIALS');

  const weak = await api.post('/api/auth/register', { body: { email: 'weak@example.com', password: '123' } });
  assertErrorShape(weak, 400, 'VALIDATION_ERROR');
  assert.ok(Array.isArray(weak.body.error.details));

  const adminRole = await api.post('/api/auth/register', {
    body: { email: 'evil-admin@example.com', password: 'very-secret-password', role: 'admin' },
  });
  assertErrorShape(adminRole, 400, 'VALIDATION_ERROR');

  const me = await api.get('/api/auth/me', { token: loginRes.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, email);

  const noToken = await api.get('/api/auth/me');
  assertErrorShape(noToken, 401, 'UNAUTHORIZED');

  const tampered = await api.get('/api/auth/me', { token: `${loginRes.body.token.slice(0, -2)}xx` });
  assertErrorShape(tampered, 401, 'INVALID_TOKEN');

  const invalidJson = await api.post('/api/auth/login', { rawBody: '{"email": "broken"' });
  assertErrorShape(invalidJson, 400, 'INVALID_JSON');

  const missingFields = await api.post('/api/auth/login', { body: {} });
  assertErrorShape(missingFields, 400, 'VALIDATION_ERROR');
  assert.ok(missingFields.body.error.details.some((d) => d.field === 'email'));

  const evalRes = await api.post('/api/eval/actors', {
    body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
  });
  const rider = evalRes.body.riders[0];
  const guard = await api.post(`/api/riders/${rider.id}/location`, {
    token: loginRes.body.token,
    body: { lat: 12.97, lng: 77.59 },
  });
  assertErrorShape(guard, 403, 'FORBIDDEN');

  const roleGuard = await api.post(`/api/riders/${rider.id}/offers/${crypto.randomUUID()}/accept`, {
    token: loginRes.body.token,
  });
  assertErrorShape(roleGuard, 403, 'FORBIDDEN');

  const nonRiderAccept = await api.post(`/api/riders/${rider.id}/offers/${crypto.randomUUID()}/accept`, {
    token: rider.token,
  });
  assertErrorShape(nonRiderAccept, 404, 'OFFER_NOT_FOUND');
});

test('eval actors hook: exact response shape, tokens and env flag', async () => {
  const res = await api.post('/api/eval/actors', {
    body: { riders: 4, restaurants: 2, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 3 },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.riders.length, 4);
  assert.equal(res.body.restaurants.length, 2);
  assert.equal(res.body.customers.length, 2);
  for (const rider of res.body.riders) {
    assert.equal(typeof rider.id, 'string');
    assert.equal(typeof rider.token, 'string');
    assert.equal(rider.capacity, 3);
  }
  for (const r of res.body.restaurants) {
    assert.equal(typeof r.id, 'string');
    assert.equal(typeof r.token, 'string');
  }
  for (const c of res.body.customers) {
    assert.equal(typeof c.id, 'string');
    assert.equal(typeof c.token, 'string');
  }
  const offers = await api.get(`/api/riders/${res.body.riders[0].id}/offers`, { token: res.body.riders[0].token });
  assert.equal(offers.status, 200);
  assert.deepEqual(offers.body.offers, []);

  const riderState = await api.get(`/api/riders/${res.body.riders[0].id}`, { token: res.body.riders[0].token });
  assert.equal(riderState.status, 200);
  assert.equal(riderState.body.rider.online, true);
  assert.equal(riderState.body.rider.capacity, 3);

  const bad = await api.post('/api/eval/actors', { body: { riders: -1, restaurants: 1, customers: 1 } });
  assertErrorShape(bad, 400, 'VALIDATION_ERROR');

  // Toggle the deployment flag at runtime to verify the hook is gated.
  ctx.app.tomato.config.enableEvalActors = false;
  try {
    const disabled = await api.post('/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 0, lng: 0 }, rider_capacity: 2 },
    });
    assertErrorShape(disabled, 404, 'EVAL_DISABLED');
  } finally {
    ctx.app.tomato.config.enableEvalActors = true;
  }
});

test('orders: idempotent creation, validation, state machine, payment gate and cancellation rules', async () => {
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 2 });
  const [restaurant] = actors.restaurants;
  const [customer, otherCustomer] = actors.customers;

  // Validation + required Idempotency-Key.
  const noKey = await api.post('/api/orders', {
    token: customer.token,
    body: { restaurant_id: restaurant.id, items: [{ name: 'Pizza', quantity: 1, price: 10 }] },
  });
  assertErrorShape(noKey, 400, 'IDEMPOTENCY_KEY_REQUIRED');

  const empty = await api.post('/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { restaurant_id: restaurant.id },
  });
  assertErrorShape(empty, 400, 'VALIDATION_ERROR');

  const badRestaurant = await api.post('/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { restaurant_id: 'not-a-uuid', total: 10 },
  });
  assertErrorShape(badRestaurant, 400, 'VALIDATION_ERROR');

  const customerCreate = await createOrder(api, customer.token, restaurant.id, { total: 19 });
  assert.equal(customerCreate.status, 'PLACED');
  assert.equal(customerCreate.total, 19);
  assert.equal(customerCreate.payment_status, 'pending');
  assert.equal(customerCreate.currency, 'USD');
  assert.equal(typeof customerCreate.id, 'string');
  const orderId = customerCreate.id;

  // Same key + same body → replay. Same key + different body → conflict.
  const key = crypto.randomUUID();
  const body = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Replay Burger', quantity: 2, price: 6.25 }],
    delivery_address: '9 Idempotent Way',
  };
  const first = await api.post('/api/orders', { token: customer.token, headers: { 'Idempotency-Key': key }, body });
  assert.equal(first.status, 201);
  assert.equal(first.body.total, 12.5);
  assert.equal(first.headers.get('location'), `/api/orders/${first.body.id}`);
  const replay = await api.post('/api/orders', { token: customer.token, headers: { 'Idempotency-Key': key }, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.id, first.body.id);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  const reused = await api.post('/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': key },
    body: { ...body, items: [{ name: 'Different', quantity: 1, price: 99 }] },
  });
  assertErrorShape(reused, 409, 'IDEMPOTENCY_KEY_REUSED');

  // Concurrent creation with the same Idempotency-Key creates exactly one order.
  const parallelKey = crypto.randomUUID();
  const parallelBody = { restaurant_id: restaurant.id, total: 8.5 };
  const parallel = await Promise.all(
    Array.from({ length: 8 }, () =>
      api.post('/api/orders', { token: customer.token, headers: { 'Idempotency-Key': parallelKey }, body: parallelBody }),
    ),
  );
  const ids = new Set(parallel.map((r) => r.body.id));
  assert.equal(ids.size, 1);
  assert.equal(parallel.filter((r) => r.status === 201).length, 1);
  assert.equal(parallel.filter((r) => r.status === 200).length, 7);
  const dbCount = await ctx.pool.query('SELECT count(*)::int AS count FROM orders WHERE idempotency_key = $1', [parallelKey]);
  assert.equal(dbCount.rows[0].count, 1);

  // Payment gate.
  const acceptUnpaid = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assertErrorShape(acceptUnpaid, 409, 'PAYMENT_REQUIRED');

  const customerAccept = await api.post(`/api/orders/${orderId}/status`, {
    token: customer.token,
    body: { status: 'ACCEPTED' },
  });
  assertErrorShape(customerAccept, 403, 'FORBIDDEN');

  const wrongCustomer = await api.get(`/api/orders/${orderId}`, { token: otherCustomer.token });
  assertErrorShape(wrongCustomer, 403, 'FORBIDDEN');

  const paid = await payOrder(api, orderId, 19);
  assert.equal(paid.status, 200);
  assert.equal(paid.body.payment_status, 'paid');

  const accepted = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');
  assert.ok(accepted.body.accepted_at);

  const selfAgain = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assertErrorShape(selfAgain, 409, 'ILLEGAL_TRANSITION');

  const skip = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'PICKED_UP' },
  });
  assertErrorShape(skip, 409, 'ILLEGAL_TRANSITION');

  const ready = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'READY' },
  });
  assert.equal(ready.status, 200);
  assert.equal(ready.body.status, 'READY');
  assert.equal(ready.body.assigned_rider_id, null);

  // Customer cannot cancel after READY; admin cannot pick up without a rider.
  const customerCancelReady = await api.post(`/api/orders/${orderId}/status`, {
    token: customer.token,
    body: { status: 'CANCELLED', reason: 'Changed my mind' },
  });
  assertErrorShape(customerCancelReady, 409, 'CANCELLATION_NOT_ALLOWED');

  const pickupNoRider = await api.post(`/api/orders/${orderId}/status`, {
    token: adminToken,
    body: { status: 'PICKED_UP' },
  });
  assertErrorShape(pickupNoRider, 409, 'NO_RIDER_ASSIGNED');

  // A dispatch offer is created asynchronously and withdrawn on cancellation.
  const { rider, offer } = await waitForAnyOffer(api, actors.riders);
  const cancelReady = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'CANCELLED', reason: 'Kitchen closed' },
  });
  assert.equal(cancelReady.status, 200);
  assert.equal(cancelReady.body.status, 'CANCELLED');
  assert.equal(cancelReady.body.cancel_reason, 'Kitchen closed');
  const offersAfterCancel = await api.get(`/api/riders/${rider.id}/offers`, { token: rider.token });
  assert.ok(!offersAfterCancel.body.offers.some((o) => o.offer_id === offer.offer_id));
  const acceptCancelled = await api.post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    token: rider.token,
  });
  assert.ok([409].includes(acceptCancelled.status));
  assert.ok(['OFFER_EXPIRED', 'ORDER_NOT_AVAILABLE'].includes(acceptCancelled.body.error.code));

  const cancelAgain = await api.post(`/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'CANCELLED' },
  });
  assert.equal(cancelAgain.status, 200);
  assert.equal(cancelAgain.body.status, 'CANCELLED');

  // Order history captures every transition with actors.
  const history = await api.get(`/api/orders/${orderId}/history`, { token: customer.token });
  assert.equal(history.status, 200);
  assert.deepEqual(
    history.body.history.map((h) => h.to_status),
    ['PLACED', 'ACCEPTED', 'READY', 'CANCELLED'],
  );
  assert.equal(history.body.history[1].actor_role, 'restaurant');

  // Second order: skip PLACED→READY is rejected; customer can cancel pre-READY.
  const second = await createOrder(api, customer.token, restaurant.id, { total: 11 });
  await payOrder(api, second.id, 11);
  const skipReady = await api.post(`/api/orders/${second.id}/status`, {
    token: restaurant.token,
    body: { status: 'READY' },
  });
  assertErrorShape(skipReady, 409, 'ILLEGAL_TRANSITION');
  const cancelPlacedPaid = await api.post(`/api/orders/${second.id}/status`, {
    token: customer.token,
    body: { status: 'CANCELLED', reason: 'No longer needed' },
  });
  assert.equal(cancelPlacedPaid.status, 200);
  assert.equal(cancelPlacedPaid.body.status, 'CANCELLED');

  const payCancelled = await payOrder(api, second.id, 11);
  assertErrorShape(payCancelled, 409, 'ORDER_CANCELLED');

  // Unknown status and malformed body.
  const bogusStatus = await api.post(`/api/orders/${second.id}/status`, {
    token: adminToken,
    body: { status: 'SHIPPED' },
  });
  assertErrorShape(bogusStatus, 400, 'VALIDATION_ERROR');
  const missingStatus = await api.post(`/api/orders/${second.id}/status`, { token: adminToken, body: {} });
  assertErrorShape(missingStatus, 400, 'VALIDATION_ERROR');

  const list = await api.get('/api/orders?limit=5', { token: customer.token });
  assert.equal(list.status, 200);
  assert.ok(list.body.orders.length >= 2);
  assert.ok(list.body.orders.every((o) => o.customer_id === customer.id));
});

test('payments: forged/stale/replayed webhooks, amount check, idempotent concurrent delivery', async () => {
  const actors = await createActors(api, { riders: 1, restaurants: 1, customers: 1 });
  const [restaurant] = actors.restaurants;
  const [customer] = actors.customers;
  const order = await createOrder(api, customer.token, restaurant.id, { total: 15.5 });

  const eventId = `evt_${crypto.randomUUID()}`;
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: 15.5 } });
  const now = Math.floor(Date.now() / 1000);

  const postWebhook = (rawBody, signature, headers = {}) =>
    api.post('/api/payments/webhook', { rawBody, headers: { 'X-Signature': signature, ...headers } });

  assertErrorShape(await postWebhook(raw, ''), 401, 'WEBHOOK_SIGNATURE_INVALID');
  assertErrorShape(await postWebhook(raw, signWebhook(raw, 'wrong-secret')), 401, 'WEBHOOK_SIGNATURE_INVALID');
  assertErrorShape(await postWebhook(raw, signWebhook(raw, TEST_WEBHOOK_SECRET, now - 301)), 401, 'WEBHOOK_TIMESTAMP_EXPIRED');
  const validSignature = signWebhook(raw, TEST_WEBHOOK_SECRET, now);
  assertErrorShape(await postWebhook(`${raw} `, validSignature), 401, 'WEBHOOK_SIGNATURE_INVALID');

  // Signed but mismatched amount → 422, order remains unpaid, event rolled back.
  const mismatchRaw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 99 } });
  assertErrorShape(await postWebhook(mismatchRaw, signWebhook(mismatchRaw)), 422, 'PAYMENT_AMOUNT_MISMATCH');
  const stillPending = await api.get(`/api/orders/${order.id}`, { token: customer.token });
  assert.equal(stillPending.body.payment_status, 'pending');

  // Signed but unknown event type → 400.
  const badTypeRaw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.failed', data: { order_id: order.id, amount: 15.5 } });
  assertErrorShape(await postWebhook(badTypeRaw, signWebhook(badTypeRaw)), 400, 'VALIDATION_ERROR');

  // Valid webhook.
  const ok = await postWebhook(raw, validSignature);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.received, true);
  assert.equal(ok.body.duplicate, false);
  assert.equal(ok.body.payment_status, 'paid');
  const paidOrder = await api.get(`/api/orders/${order.id}`, { token: customer.token });
  assert.equal(paidOrder.body.payment_status, 'paid');

  // Exact replay: acknowledged idempotently, not re-processed.
  const replay = await postWebhook(raw, validSignature);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  const events = await ctx.pool.query('SELECT count(*)::int AS count FROM payment_events WHERE id = $1', [eventId]);
  assert.equal(events.rows[0].count, 1);

  // Same event id with a different payload is rejected.
  const reusedRaw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: 15.5, extra: true } });
  assertErrorShape(await postWebhook(reusedRaw, signWebhook(reusedRaw)), 409, 'WEBHOOK_EVENT_ID_REUSED');

  // A different event id for the already-paid order is idempotent.
  const secondEventRaw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 15.5 } });
  const secondEvent = await postWebhook(secondEventRaw, signWebhook(secondEventRaw));
  assert.equal(secondEvent.status, 200);
  assert.equal(secondEvent.body.already_paid, true);

  // Concurrent duplicate deliveries of one event: exactly one processes it.
  const order2 = await createOrder(api, customer.token, restaurant.id, { total: 7 });
  const concurrentEventId = `evt_${crypto.randomUUID()}`;
  const concurrentRaw = JSON.stringify({ id: concurrentEventId, type: 'payment.succeeded', data: { order_id: order2.id, amount: 7 } });
  const concurrentSig = signWebhook(concurrentRaw);
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => postWebhook(concurrentRaw, concurrentSig)),
  );
  assert.ok(responses.every((r) => r.status === 200), JSON.stringify(responses.map((r) => r.status)));
  assert.equal(responses.filter((r) => r.body.duplicate === false).length, 1);
  assert.equal(responses.filter((r) => r.body.duplicate === true).length, 7);
  const ledger = await ctx.pool.query('SELECT count(*)::int AS count FROM payment_events WHERE id = $1', [concurrentEventId]);
  assert.equal(ledger.rows[0].count, 1);

  // Signed payment for an unknown order → 404 and the ledger row is rolled back.
  const ghostEventId = `evt_${crypto.randomUUID()}`;
  const ghostRaw = JSON.stringify({ id: ghostEventId, type: 'payment.succeeded', data: { order_id: crypto.randomUUID(), amount: 5 } });
  assertErrorShape(await postWebhook(ghostRaw, signWebhook(ghostRaw)), 404, 'ORDER_NOT_FOUND');
  const ghostLedger = await ctx.pool.query('SELECT count(*)::int AS count FROM payment_events WHERE id = $1', [ghostEventId]);
  assert.equal(ghostLedger.rows[0].count, 0);

  // Paid order can now be accepted.
  const accept = await api.post(`/api/orders/${order2.id}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(accept.status, 200);
  assert.equal(accept.body.status, 'ACCEPTED');
  await sleep(10);
});
