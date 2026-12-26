import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  startTestApp,
  resetAppData,
  createActors,
  makeReadyOrder,
  waitForAnyOffer,
  collectOffers,
  sortRidersByDistanceFrom,
  keepRidersOnline,
  openSse,
  sleep,
  waitFor,
} from './helpers.js';

let ctx;
let api;
const RIDER_OFFLINE_SECONDS = 3;
const OFFER_TIMEOUT_SECONDS = 1;

before(async () => {
  ctx = await startTestApp({
    OFFER_TIMEOUT_SECONDS: String(OFFER_TIMEOUT_SECONDS),
    RIDER_OFFLINE_SECONDS: String(RIDER_OFFLINE_SECONDS),
    DISPATCH_RETRY_MS: '80',
    DISPATCH_REOFFER_COOLDOWN_SECONDS: '30',
  });
  api = ctx.api;
});

after(async () => {
  await ctx.app.close();
});

async function pingRiders(riders) {
  for (const rider of riders) {
    const res = await api.post(`/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: rider.lat, lng: rider.lng },
    });
    assert.equal(res.status, 200);
  }
}

test('dispatch: nearest online rider gets the offer first; timeout hands off to the next nearest', async () => {
  await resetAppData(ctx);
  const actors = await createActors(api, { riders: 3, restaurants: 1, customers: 1, rider_capacity: 2 });
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[0];
  const sorted = sortRidersByDistanceFrom(actors.riders, restaurant);
  await pingRiders(actors.riders);

  const order = await makeReadyOrder(api, { customer, restaurant, total: 18 });

  const first = await waitForAnyOffer(api, actors.riders);
  assert.equal(first.rider.id, sorted[0].id, 'nearest rider should receive the first offer');
  assert.equal(first.offer.order_id, order.id);
  assert.ok(first.offer.expires_in_seconds <= OFFER_TIMEOUT_SECONDS);
  assert.ok(first.offer.distance_m >= 0);
  assert.equal(first.offer.pickup.restaurant_id, restaurant.id);

  const offersNow = await collectOffers(api, actors.riders);
  assert.equal(offersNow.length, 1, 'exactly one pending offer exists for an order');

  const stillUnassigned = await api.get(`/api/orders/${order.id}`, { token: customer.token });
  assert.equal(stillUnassigned.body.status, 'READY');
  assert.equal(stillUnassigned.body.assigned_rider_id, null);

  // Do not accept. After the 1s offer timeout the worker must offer the next nearest rider.
  const second = await waitForAnyOffer(api, actors.riders, {
    excludeOfferIds: [first.offer.offer_id],
    timeoutMs: 3000,
  });
  assert.notEqual(second.rider.id, first.rider.id);
  assert.equal(second.rider.id, sorted[1].id, 'second nearest rider should receive the handoff');
  assert.equal(second.offer.order_id, order.id);
  assert.equal(second.offer.sequence, 2);

  const offersAfter = await collectOffers(api, actors.riders);
  assert.equal(offersAfter.length, 1);
  assert.equal(offersAfter[0].rider.id, sorted[1].id);

  // The expired offer is no longer acceptable.
  const late = await api.post(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, {
    token: first.rider.token,
  });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');

  const row = await ctx.pool.query('SELECT assigned_rider_id FROM orders WHERE id = $1', [order.id]);
  assert.equal(row.rows[0].assigned_rider_id, null);
});

test('accept: atomic assignment, idempotent retries, capacity limits, pickup/delivery and terminal rules', async () => {
  await resetAppData(ctx);
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 1, rider_capacity: 1 });
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[0];
  await pingRiders(actors.riders);

  const order1 = await makeReadyOrder(api, { customer, restaurant, total: 20 });
  const first = await waitForAnyOffer(api, actors.riders);
  const riderA = first.rider;
  const otherRider = actors.riders.find((r) => r.id !== riderA.id);

  const wrongRider = await api.post(`/api/riders/${otherRider.id}/offers/${first.offer.offer_id}/accept`, {
    token: otherRider.token,
  });
  assert.equal(wrongRider.status, 403);

  const accept = await api.post(`/api/riders/${riderA.id}/offers/${first.offer.offer_id}/accept`, {
    token: riderA.token,
  });
  assert.equal(accept.status, 200, accept.text);
  assert.equal(accept.body.id, order1.id);
  assert.equal(accept.body.status, 'READY');
  assert.equal(accept.body.assigned_rider_id, riderA.id);
  assert.equal(accept.body.offer.status, 'ACCEPTED');
  assert.equal(accept.body.offer.offer_id, first.offer.offer_id);
  assert.equal(accept.body.order.assigned_rider_id, riderA.id);

  // Parallel retries of the same accept are idempotent and never create a second assignment.
  const repeats = await Promise.all(
    Array.from({ length: 5 }, () =>
      api.post(`/api/riders/${riderA.id}/offers/${first.offer.offer_id}/accept`, { token: riderA.token }),
    ),
  );
  assert.ok(repeats.every((r) => r.status === 200), JSON.stringify(repeats.map((r) => r.status)));
  assert.ok(repeats.every((r) => r.body.assigned_rider_id === riderA.id));
  assert.ok(repeats.filter((r) => r.body.idempotent === true).length >= 4);
  const acceptedCount = await ctx.pool.query(
    `SELECT count(*)::int AS count FROM dispatch_offers WHERE order_id = $1 AND status = 'ACCEPTED'`,
    [order1.id],
  );
  assert.equal(acceptedCount.rows[0].count, 1);

  const riderState = await api.get(`/api/riders/${riderA.id}`, { token: riderA.token });
  assert.equal(riderState.body.rider.active_orders, 1);
  assert.equal(riderState.body.rider.available_capacity, 0);
  assert.equal(riderState.body.active_orders.length, 1);

  // Rider A is at capacity (1), so the next READY order must go to the other rider.
  const order2 = await makeReadyOrder(api, { customer, restaurant, total: 12 });
  const second = await waitForAnyOffer(api, actors.riders);
  assert.equal(second.rider.id, otherRider.id, 'full rider must not receive another offer');
  assert.equal(second.offer.order_id, order2.id);
  const accept2 = await api.post(`/api/riders/${otherRider.id}/offers/${second.offer.offer_id}/accept`, {
    token: otherRider.token,
  });
  assert.equal(accept2.status, 200);
  assert.equal(accept2.body.assigned_rider_id, otherRider.id);

  // With both riders at capacity, a third READY order gets no offer.
  const order3 = await makeReadyOrder(api, { customer, restaurant, total: 9 });
  await pingRiders(actors.riders);
  await sleep(350);
  assert.equal((await collectOffers(api, actors.riders)).length, 0, 'no offer when every rider is at capacity');
  const third = await api.get(`/api/orders/${order3.id}`, { token: customer.token });
  assert.equal(third.body.status, 'READY');
  assert.equal(third.body.assigned_rider_id, null);

  // Cancel the unassigned order; freeing capacity on delivery is covered below.
  const cancel3 = await api.post(`/api/orders/${order3.id}/status`, {
    token: restaurant.token,
    body: { status: 'CANCELLED', reason: 'Test cleanup' },
  });
  assert.equal(cancel3.status, 200);

  // Pickup/delivery permissions and terminal state.
  const restaurantPickup = await api.post(`/api/orders/${order1.id}/status`, {
    token: restaurant.token,
    body: { status: 'PICKED_UP' },
  });
  assert.equal(restaurantPickup.status, 403);
  const wrongPickup = await api.post(`/api/orders/${order1.id}/status`, {
    token: otherRider.token,
    body: { status: 'PICKED_UP' },
  });
  assert.equal(wrongPickup.status, 403);
  const pickup = await api.post(`/api/orders/${order1.id}/status`, {
    token: riderA.token,
    body: { status: 'PICKED_UP' },
  });
  assert.equal(pickup.status, 200);
  assert.equal(pickup.body.status, 'PICKED_UP');
  assert.ok(pickup.body.picked_up_at);

  const restaurantDeliver = await api.post(`/api/orders/${order1.id}/status`, {
    token: restaurant.token,
    body: { status: 'DELIVERED' },
  });
  assert.equal(restaurantDeliver.status, 403);
  const deliver = await api.post(`/api/orders/${order1.id}/status`, {
    token: riderA.token,
    body: { status: 'DELIVERED' },
  });
  assert.equal(deliver.status, 200);
  assert.equal(deliver.body.status, 'DELIVERED');
  assert.ok(deliver.body.delivered_at);
  assert.equal(deliver.body.payment_status, 'paid');

  const cancelDelivered = await api.post(`/api/orders/${order1.id}/status`, {
    token: restaurant.token,
    body: { status: 'CANCELLED' },
  });
  assert.equal(cancelDelivered.status, 409);
  assert.equal(cancelDelivered.body.error.code, 'ILLEGAL_TRANSITION');

  // Deliver order2 too: rider capacity is released automatically.
  const pickup2 = await api.post(`/api/orders/${order2.id}/status`, {
    token: otherRider.token,
    body: { status: 'PICKED_UP' },
  });
  assert.equal(pickup2.status, 200);
  const deliver2 = await api.post(`/api/orders/${order2.id}/status`, {
    token: otherRider.token,
    body: { status: 'DELIVERED' },
  });
  assert.equal(deliver2.status, 200);
  const stateAfter = await api.get(`/api/riders/${riderA.id}`, { token: riderA.token });
  assert.equal(stateAfter.body.rider.active_orders, 0);
  assert.equal(stateAfter.body.rider.available_capacity, 1);
});

test('dispatch race: accepting an expired offer concurrently with the new offer cannot double-assign', async () => {
  await resetAppData(ctx);
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 1, rider_capacity: 2 });
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[0];
  const stopPinging = keepRidersOnline(api, actors.riders, 300);
  try {
    await pingRiders(actors.riders);
    const order = await makeReadyOrder(api, { customer, restaurant, total: 14 });

    const first = await waitForAnyOffer(api, actors.riders);
    // Let the 1s offer expire; the worker creates the offer for the other rider.
    const second = await waitForAnyOffer(api, actors.riders, {
      excludeOfferIds: [first.offer.offer_id],
      timeoutMs: 3000,
    });
    assert.notEqual(first.rider.id, second.rider.id);

    const requests = [
      api.post(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, { token: first.rider.token }),
      api.post(`/api/riders/${second.rider.id}/offers/${second.offer.offer_id}/accept`, { token: second.rider.token }),
      api.post(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, { token: first.rider.token }),
      api.post(`/api/riders/${second.rider.id}/offers/${second.offer.offer_id}/accept`, { token: second.rider.token }),
      api.post(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, { token: first.rider.token }),
      api.post(`/api/riders/${second.rider.id}/offers/${second.offer.offer_id}/accept`, { token: second.rider.token }),
    ];
    const results = await Promise.all(requests);

    const oldOfferResults = results.filter((_, index) => index % 2 === 0);
    const newOfferResults = results.filter((_, index) => index % 2 === 1);
    for (const res of oldOfferResults) {
      assert.equal(res.status, 409, `stale accept should fail: ${res.status} ${res.text}`);
      assert.equal(res.body.error.code, 'OFFER_EXPIRED');
    }
    for (const res of newOfferResults) {
      assert.equal(res.status, 200, `new accept should succeed: ${res.status} ${res.text}`);
      assert.equal(res.body.assigned_rider_id, second.rider.id);
    }

    const orderRow = await ctx.pool.query('SELECT status, assigned_rider_id FROM orders WHERE id = $1', [order.id]);
    assert.equal(orderRow.rows[0].status, 'READY');
    assert.equal(orderRow.rows[0].assigned_rider_id, second.rider.id);

    const offerCounts = await ctx.pool.query(
      `SELECT status, count(*)::int AS count FROM dispatch_offers WHERE order_id = $1 GROUP BY status ORDER BY status`,
      [order.id],
    );
    const byStatus = Object.fromEntries(offerCounts.rows.map((r) => [r.status, r.count]));
    assert.equal(byStatus.ACCEPTED, 1);
    assert.equal(byStatus.EXPIRED, 1);
    assert.equal(byStatus.PENDING ?? 0, 0);

    // A later retry of the stale accept is still rejected.
    const lateAgain = await api.post(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, {
      token: first.rider.token,
    });
    assert.equal(lateAgain.status, 409);
    assert.equal(lateAgain.body.error.code, 'OFFER_EXPIRED');
  } finally {
    stopPinging();
  }
});

test('capacity race: parallel accepts by one rider never exceed capacity', async () => {
  await resetAppData(ctx);
  const actors = await createActors(api, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
  const rider = actors.riders[0];
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[0];

  // Stop the worker so we can stage three simultaneous offers for the same
  // rider (the dispatcher itself would only issue one at a time).
  await ctx.app.tomato.worker.stop();
  try {
    const orders = [];
    for (let i = 0; i < 3; i += 1) {
      orders.push(await makeReadyOrder(api, { customer, restaurant, total: 10 + i }));
    }
    const offers = [];
    for (const order of orders) {
      const offerId = crypto.randomUUID();
      await ctx.pool.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, offered_at, expires_at, distance_m, sequence)
         VALUES ($1, $2, $3, 'PENDING', now(), now() + interval '30 seconds', 100, 1)`,
        [offerId, order.id, rider.id],
      );
      offers.push({ offerId, orderId: order.id });
    }

    await ctx.app.tomato.worker.start();
    await sleep(80);

    const results = await Promise.all(
      offers.map((o) =>
        api.post(`/api/riders/${rider.id}/offers/${o.offerId}/accept`, { token: rider.token }),
      ),
    );
    const successes = results.filter((r) => r.status === 200);
    const failures = results.filter((r) => r.status !== 200);
    assert.equal(successes.length, 2, JSON.stringify(results.map((r) => [r.status, r.body?.error?.code])));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].status, 409);
    assert.equal(failures[0].body.error.code, 'RIDER_AT_CAPACITY');

    const active = await ctx.pool.query(
      `SELECT count(*)::int AS count FROM orders
       WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
      [rider.id],
    );
    assert.equal(active.rows[0].count, 2);
    const accepted = await ctx.pool.query(
      `SELECT count(*)::int AS count FROM dispatch_offers WHERE rider_id = $1 AND status = 'ACCEPTED'`,
      [rider.id],
    );
    assert.equal(accepted.rows[0].count, 2);
    const riderState = await api.get(`/api/riders/${rider.id}`, { token: rider.token });
    assert.equal(riderState.body.rider.active_orders, 2);
    assert.equal(riderState.body.rider.available_capacity, 0);

    // Bonus: the two active orders are returned as one batched route.
    const route = await api.get(`/api/riders/${rider.id}/route`, { token: rider.token });
    assert.equal(route.status, 200, route.text);
    assert.equal(route.body.batch_size, 2);
    assert.equal(route.body.batched, true);
    assert.deepEqual(route.body.stops.map((s) => s.type), ['pickup', 'pickup', 'dropoff', 'dropoff']);
    assert.equal(new Set(route.body.order_ids).size, 2);
    assert.ok(route.body.total_distance_m > 0);
    const otherRoute = await api.get(`/api/riders/${rider.id}/route`, {
      token: (await createActors(api, { riders: 1, restaurants: 0, customers: 0 })).riders[0].token,
    });
    assert.equal(otherRoute.status, 403);
  } finally {
    // Ensure worker is running for subsequent tests if an assertion failed.
    if (!ctx.app.tomato.worker.running) await ctx.app.tomato.worker.start();
  }
});

test('cancel while offer pending withdraws the offer; silent riders go offline and get no offers', async () => {
  await resetAppData(ctx);
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 1, rider_capacity: 2 });
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[0];
  const sorted = sortRidersByDistanceFrom(actors.riders, restaurant);
  await pingRiders(actors.riders);

  const cancelledOrder = await makeReadyOrder(api, { customer, restaurant, total: 16 });
  const pending = await waitForAnyOffer(api, actors.riders);
  const cancel = await api.post(`/api/orders/${cancelledOrder.id}/status`, {
    token: restaurant.token,
    body: { status: 'CANCELLED', reason: 'Restaurant closed early' },
  });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.status, 'CANCELLED');
  const acceptAfterCancel = await api.post(`/api/riders/${pending.rider.id}/offers/${pending.offer.offer_id}/accept`, {
    token: pending.rider.token,
  });
  assert.equal(acceptAfterCancel.status, 409);
  await sleep(250);
  assert.equal((await collectOffers(api, actors.riders)).length, 0);

  // Offline detection: let every eval rider go silent for > RIDER_OFFLINE_SECONDS.
  await sleep(RIDER_OFFLINE_SECONDS * 1000 + 250);
  const offlineNearest = await api.get(`/api/riders/${sorted[0].id}`, { token: sorted[0].token });
  assert.equal(offlineNearest.body.rider.online, false);
  const offlineOffers = await api.get(`/api/riders/${sorted[0].id}/offers`, { token: sorted[0].token });
  assert.equal(offlineOffers.status, 200);

  // Only the farther rider pings; the silent but nearer rider must not get an offer.
  const onlineRider = sorted[1];
  await api.post(`/api/riders/${onlineRider.id}/location`, {
    token: onlineRider.token,
    body: { lat: onlineRider.lat, lng: onlineRider.lng },
  });
  const nearestNow = await api.get(`/api/riders/${sorted[0].id}`, { token: sorted[0].token });
  assert.equal(nearestNow.body.rider.online, false);
  const onlineNow = await api.get(`/api/riders/${onlineRider.id}`, { token: onlineRider.token });
  assert.equal(onlineNow.body.rider.online, true);

  const secondOrder = await makeReadyOrder(api, { customer, restaurant, total: 13 });
  const offer = await waitForAnyOffer(api, actors.riders);
  assert.equal(offer.rider.id, onlineRider.id, 'offline nearest rider must be skipped');
  assert.equal(offer.offer.order_id, secondOrder.id);
  const accept = await api.post(`/api/riders/${onlineRider.id}/offers/${offer.offer.offer_id}/accept`, {
    token: onlineRider.token,
  });
  assert.equal(accept.status, 200);

  // Now let that rider fall silent as well. No online rider remains, so a new
  // READY order must not be offered to anyone.
  await sleep(RIDER_OFFLINE_SECONDS * 1000 + 250);
  const silent = await api.get(`/api/riders/${onlineRider.id}`, { token: onlineRider.token });
  assert.equal(silent.body.rider.online, false);
  const thirdOrder = await makeReadyOrder(api, { customer, restaurant, total: 11 });
  await sleep(350);
  assert.equal((await collectOffers(api, actors.riders)).length, 0);
  const third = await api.get(`/api/orders/${thirdOrder.id}`, { token: customer.token });
  assert.equal(third.body.status, 'READY');
  assert.equal(third.body.assigned_rider_id, null);
});

test('live tracking (SSE): snapshot, rider.assigned, rider.location with updating ETA, status changes and auth', async () => {
  await resetAppData(ctx);
  const actors = await createActors(api, { riders: 2, restaurants: 1, customers: 2, rider_capacity: 2 });
  const restaurant = actors.restaurants[0];
  const [customer, otherCustomer] = actors.customers;
  await pingRiders(actors.riders);

  const order = await makeReadyOrder(api, { customer, restaurant, total: 22 });
  const pending = await waitForAnyOffer(api, actors.riders);
  const rider = pending.rider;

  const sse = await openSse(ctx.baseUrl, order.id, customer.token);
  assert.equal(sse.response.status, 200);
  assert.match(sse.response.headers.get('content-type'), /text\/event-stream/);
  try {
    const snapshot = await sse.waitForEvent((e) => e.type === 'snapshot');
    assert.equal(snapshot.order_id, order.id);
    assert.equal(snapshot.status, 'READY');
    assert.equal(snapshot.assigned_rider_id, null);
    assert.ok(snapshot.eta_seconds > 0);
    assert.ok(Date.parse(snapshot.eta_at) > Date.now() - 1000);

    const accept = await api.post(`/api/riders/${rider.id}/offers/${pending.offer.offer_id}/accept`, {
      token: rider.token,
    });
    assert.equal(accept.status, 200);
    const assignedEvent = await sse.waitForEvent((e) => e.type === 'rider.assigned');
    assert.equal(assignedEvent.assigned_rider_id, rider.id);
    assert.equal(assignedEvent.rider.id, rider.id);
    assert.equal(assignedEvent.rider.name, rider.name);
    assert.ok(assignedEvent.rider_location);
    assert.ok(assignedEvent.eta_seconds > 0);
    assert.ok(assignedEvent.eta_seconds <= snapshot.eta_seconds + 60);

    // First ping from the rider's seeded position.
    const ping1 = await api.post(`/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: rider.lat, lng: rider.lng, heading: 90, speed_mps: 5.5 },
    });
    assert.equal(ping1.status, 200);
    assert.deepEqual(ping1.body.updated_orders, [order.id]);
    const loc1 = await sse.waitForEvent((e) => e.type === 'rider.location');
    assert.ok(loc1.eta_seconds > 0);
    assert.ok(Math.abs(loc1.rider_location.lat - rider.lat) < 1e-6);

    // Move the rider to the restaurant: the pickup leg disappears, ETA decreases.
    const ping2 = await api.post(`/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: restaurant.lat, lng: restaurant.lng, heading: 90, speed_mps: 0 },
    });
    assert.equal(ping2.status, 200);
    const loc2 = await sse.waitForEvent(
      (e) => e.type === 'rider.location' && Math.abs(e.rider_location.lat - restaurant.lat) < 1e-6,
    );
    assert.ok(loc2.eta_seconds < loc1.eta_seconds, `ETA should fall: ${loc1.eta_seconds} -> ${loc2.eta_seconds}`);
    assert.ok(loc2.eta_at < loc1.eta_at || loc2.eta_seconds < loc1.eta_seconds);

    const pickup = await api.post(`/api/orders/${order.id}/status`, {
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(pickup.status, 200);
    const pickedEvent = await sse.waitForEvent((e) => e.type === 'order.updated' && e.status === 'PICKED_UP');
    assert.ok(pickedEvent.eta_seconds > 0);
    assert.ok(pickedEvent.eta_seconds < loc2.eta_seconds, 'picked up ETA should drop the pickup service time');

    const deliver = await api.post(`/api/orders/${order.id}/status`, {
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(deliver.status, 200);
    const deliveredEvent = await sse.waitForEvent((e) => e.type === 'order.updated' && e.status === 'DELIVERED');
    assert.equal(deliveredEvent.eta_seconds, 0);
    assert.equal(deliveredEvent.payment_status, 'paid');
  } finally {
    await sse.close();
  }

  // Non-owner cannot subscribe; invalid token is rejected.
  const forbidden = await openSse(ctx.baseUrl, order.id, otherCustomer.token);
  assert.equal(forbidden.error.status, 403);
  const unauth = await openSse(ctx.baseUrl, order.id, 'not-a-token');
  assert.equal(unauth.error.status, 401);

  // EventSource-style query token and JSON snapshot fallback both work.
  const querySse = await openSse(ctx.baseUrl, order.id, customer.token, { queryToken: true });
  try {
    assert.equal(querySse.response.status, 200);
    const snap = await querySse.waitForEvent((e) => e.type === 'snapshot');
    assert.equal(snap.status, 'DELIVERED');
    assert.equal(snap.eta_seconds, 0);
  } finally {
    await querySse.close();
  }

  const jsonSnapshot = await api.get(`/api/orders/${order.id}/track`, {
    token: customer.token,
    headers: { Accept: 'application/json' },
  });
  assert.equal(jsonSnapshot.status, 200);
  assert.equal(jsonSnapshot.body.type, 'snapshot');
  assert.equal(jsonSnapshot.body.status, 'DELIVERED');
  assert.equal(jsonSnapshot.body.rider.id, rider.id);
});
