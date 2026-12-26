import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { seedDatabase } from '../src/db/seed.js';
import {
  startTestApp,
  resetAppData,
  createActors,
  login,
  makeReadyOrder,
  waitForAnyOffer,
  sleep,
} from './helpers.js';

let ctx;
let api;
let adminToken;

before(async () => {
  ctx = await startTestApp({
    OFFER_TIMEOUT_SECONDS: '1',
    RIDER_OFFLINE_SECONDS: '6',
    DISPATCH_RETRY_MS: '80',
    DISPATCH_REOFFER_COOLDOWN_SECONDS: '30',
  });
  api = ctx.api;
});

after(async () => {
  await ctx.app.close();
});

async function freshDomain() {
  await resetAppData(ctx);
  await seedDatabase(ctx.pool, ctx.app.tomato.config, { log: () => {} });
  adminToken = await login(api, 'admin@test.local', 'AdminPass!123');
}

async function ask(token, body) {
  return api.post('/api/support/ask', { token, body });
}

test('support: "where is my order?" is grounded in real order and rider state via tool calls', async () => {
  await freshDomain();
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 2, rider_capacity: 2 });
  const restaurant = actors.restaurants[0];
  const [customer, otherCustomer] = actors.customers;
  for (const rider of actors.riders) {
    await api.post(`/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: rider.lat, lng: rider.lng } });
  }

  const order = await makeReadyOrder(api, { customer, restaurant, total: 17 });
  const pending = await waitForAnyOffer(api, actors.riders);

  // Before any rider accepts, the answer must say READY and no rider assigned.
  const beforeAccept = await ask(customer.token, { question: 'Where is my order?' });
  assert.equal(beforeAccept.status, 200, beforeAccept.text);
  assert.equal(beforeAccept.body.intent, 'where_is_my_order');
  assert.equal(beforeAccept.body.order_id, order.id);
  assert.equal(beforeAccept.body.grounded, true);
  assert.equal(beforeAccept.body.generated_by, 'rules');
  const toolsBefore = beforeAccept.body.tool_calls.map((t) => t.tool);
  assert.ok(toolsBefore.includes('find_latest_order'));
  assert.ok(toolsBefore.includes('get_order_status'));
  assert.ok(toolsBefore.includes('get_rider_location'));
  assert.equal(beforeAccept.body.facts.status, 'READY');
  assert.equal(beforeAccept.body.facts.rider, null);
  assert.equal(beforeAccept.body.facts.eta_seconds > 0, true);
  assert.match(beforeAccept.body.answer, /is READY/);
  assert.match(beforeAccept.body.answer, /waiting for a rider/);
  assert.match(beforeAccept.body.answer, /no rider assigned yet/);
  assert.doesNotMatch(beforeAccept.body.answer, /on the way with rider/);
  const statusTool = beforeAccept.body.tool_calls.find((t) => t.tool === 'get_order_status');
  assert.equal(statusTool.result.status, 'READY');
  assert.equal(statusTool.result.order_id, order.id);

  // Rider accepts and pings at the restaurant. The next answer cites real rider + ETA.
  const accept = await api.post(`/api/riders/${pending.rider.id}/offers/${pending.offer.offer_id}/accept`, {
    token: pending.rider.token,
  });
  assert.equal(accept.status, 200);
  await api.post(`/api/riders/${pending.rider.id}/location`, {
    token: pending.rider.token,
    body: { lat: restaurant.lat, lng: restaurant.lng, speed_mps: 0 },
  });
  const dbOrder = await api.get(`/api/orders/${order.id}`, { token: customer.token });
  assert.equal(dbOrder.body.assigned_rider_id, pending.rider.id);

  const afterAccept = await ask(customer.token, { question: "Where's my food?", order_id: order.id });
  assert.equal(afterAccept.status, 200, afterAccept.text);
  assert.equal(afterAccept.body.intent, 'where_is_my_order');
  assert.equal(afterAccept.body.facts.status, dbOrder.body.status);
  assert.equal(afterAccept.body.facts.rider.id, pending.rider.id);
  assert.ok(afterAccept.body.facts.eta_seconds > 0);
  assert.match(afterAccept.body.answer, /is READY for pickup/);
  assert.ok(afterAccept.body.answer.includes(pending.rider.name));
  assert.match(afterAccept.body.answer, /km from the restaurant/);
  assert.match(afterAccept.body.answer, /Current ETA is about \d+ minute/);
  const toolsAfter = afterAccept.body.tool_calls.map((t) => t.tool);
  assert.deepEqual(toolsAfter, ['get_order_status', 'get_rider_location', 'classify_delay']);

  // Non-owners cannot use support to read someone else's order.
  const forbidden = await ask(otherCustomer.token, { question: 'Where is my order?', order_id: order.id });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');

  // Customer with no orders gets an honest "couldn't find" answer, not an invented status.
  const fresh = await createActors(api, { riders: 0, restaurants: 0, customers: 1, rider_capacity: 2 });
  const noOrders = await ask(fresh.customers[0].token, { question: 'Where is my order?' });
  assert.equal(noOrders.status, 200);
  assert.equal(noOrders.body.order_id, null);
  assert.match(noOrders.body.answer, /couldn't find any orders/);
  assert.equal(noOrders.body.tool_calls[0].tool, 'find_latest_order');
  assert.equal(noOrders.body.tool_calls[0].result, null);

  // Unknown intent, missing order, validation.
  const unknown = await ask(customer.token, { question: 'Tell me a joke' });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.intent, 'unknown');
  assert.deepEqual(unknown.body.tool_calls, []);
  const missing = await ask(customer.token, { question: 'Where is my order?', order_id: crypto.randomUUID() });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'ORDER_NOT_FOUND');
  const invalid = await ask(customer.token, { question: '' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');
});

test('support + ops: "why is it late?" and delay classification come from real timestamps and telemetry', async () => {
  await freshDomain();
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 2, rider_capacity: 2 });
  const restaurant = actors.restaurants[0];
  const [customer, otherCustomer] = actors.customers;
  for (const rider of actors.riders) {
    await api.post(`/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: rider.lat, lng: rider.lng } });
  }

  const order = await makeReadyOrder(api, { customer, restaurant, total: 21 });
  // No rider accepts. Simulate time passing: READY 4 minutes ago, promise 10
  // minutes in the past. The worker still creates/expires real offers.
  await ctx.pool.query(
    `UPDATE orders SET promised_at = now() - interval '10 minutes', ready_at = now() - interval '4 minutes' WHERE id = $1`,
    [order.id],
  );
  // Let at least one offer expire so the classifier sees a real timeout.
  await sleep(1300);

  const answer = await ask(customer.token, { question: 'Why is my order late?', order_id: order.id });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.intent, 'why_late');
  assert.equal(answer.body.facts.status, 'READY');
  assert.equal(answer.body.facts.rider, null);
  assert.equal(answer.body.facts.delay.is_late, true);
  assert.ok(answer.body.facts.delay.minutes_late >= 9.5);
  assert.ok(['NO_RIDER_AVAILABLE', 'RIDERS_NOT_RESPONDING'].includes(answer.body.facts.delay.primary_reason.code));
  assert.match(answer.body.answer, /past its promised time/);
  assert.match(answer.body.answer, /Current status: READY/);
  assert.match(answer.body.answer, /waiting for an available rider/i);
  const toolNames = answer.body.tool_calls.map((t) => t.tool);
  assert.ok(toolNames.includes('classify_delay'));
  assert.ok(toolNames.includes('get_order_status'));
  assert.ok(toolNames.includes('get_rider_location'));
  const delayTool = answer.body.tool_calls.find((t) => t.tool === 'classify_delay');
  assert.equal(delayTool.result.is_late, true);
  const reasonCodes = delayTool.result.reasons.map((r) => r.code);
  assert.ok(reasonCodes.includes('NO_RIDER_AVAILABLE'));
  assert.ok(reasonCodes.includes('RIDERS_NOT_RESPONDING'));

  // An order that is not late gets an honest "not past its promised time" answer.
  const onTrackActors = await createActors(api, { riders: 0, restaurants: 0, customers: 1, rider_capacity: 2 });
  const onTrackCustomer = onTrackActors.customers[0];
  const onTrackOrder = await makeReadyOrder(api, { customer: onTrackCustomer, restaurant, total: 5 });
  const onTrackAnswer = await ask(onTrackCustomer.token, {
    question: 'Why is my order late?',
    order_id: onTrackOrder.id,
  });
  assert.equal(onTrackAnswer.status, 200);
  assert.equal(onTrackAnswer.body.intent, 'why_late');
  assert.equal(onTrackAnswer.body.facts.delay.is_late, false);
  assert.match(onTrackAnswer.body.answer, /is not past its promised time yet/);
  assert.match(onTrackAnswer.body.answer, /Current status: READY/);

  // Another customer cannot probe delay info for this order.
  const forbidden = await ask(otherCustomer.token, { question: 'Why is my order late?', order_id: order.id });
  assert.equal(forbidden.status, 403);

  // Ops delay dashboard (admin only) classifies flagged orders with reasons.
  const delays = await api.get('/api/ops/delays?limit=20', { token: adminToken });
  assert.equal(delays.status, 200, delays.text);
  const flagged = delays.body.orders.find((o) => o.order_id === order.id);
  assert.ok(flagged, 'late order should be flagged for ops');
  assert.equal(flagged.status, 'READY');
  assert.equal(flagged.is_late, true);
  assert.ok(flagged.minutes_late >= 9.5);
  assert.ok(flagged.reasons.some((r) => r.code === 'NO_RIDER_AVAILABLE'));
  assert.ok(flagged.reasons.some((r) => r.code === 'RIDERS_NOT_RESPONDING'));
  assert.ok(delays.body.delayed_count >= 1);
  assert.ok(delays.body.by_reason[flagged.primary_reason.code] >= 1);
  assert.ok(delays.body.flagged_count >= 1);

  const customerOps = await api.get('/api/ops/delays', { token: customer.token });
  assert.equal(customerOps.status, 403);
  assert.equal(customerOps.body.error.code, 'FORBIDDEN');
  const noAuthOps = await api.get('/api/ops/overview');
  assert.equal(noAuthOps.status, 401);

  const overview = await api.get('/api/ops/overview', { token: adminToken });
  assert.equal(overview.status, 200);
  assert.ok(overview.body.orders_by_status.READY >= 2);
  assert.ok(overview.body.riders_online >= 2);
  assert.ok(overview.body.queue);
  assert.ok(Array.isArray(overview.body.surge_cells));

  const surge = await api.get('/api/ops/surge', { token: adminToken });
  assert.equal(surge.status, 200);
  assert.ok(Array.isArray(surge.body.cells));
});
