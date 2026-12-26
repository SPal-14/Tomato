import test from 'node:test';
import assert from 'node:assert/strict';
import { signJwt, verifyJwt } from '../src/lib/jwt.js';
import { hashPassword, verifyPassword } from '../src/lib/password.js';
import { geohashEncode, haversineMeters, offsetLatLng } from '../src/lib/geo.js';
import { authorizeTransition, ALLOWED_TRANSITIONS } from '../src/modules/orders/stateMachine.js';
import { computeEtaSeconds } from '../src/modules/tracking/eta.js';
import { classifyDelay } from '../src/modules/support/delayClassifier.js';
import { classifyIntent } from '../src/modules/support/service.js';
import { multiplierFor } from '../src/modules/dispatch/surge.js';
import { parseSignatureHeader, verifyWebhookSignature } from '../src/modules/payments/routes.js';
import { loadConfig } from '../src/config.js';
import { buildBatchRoute } from '../src/modules/riders/route.js';

const restaurant = { id: 'restaurant-1', role: 'restaurant' };
const otherRestaurant = { id: 'restaurant-2', role: 'restaurant' };
const customer = { id: 'customer-1', role: 'customer' };
const otherCustomer = { id: 'customer-2', role: 'customer' };
const rider = { id: 'rider-1', role: 'rider' };
const otherRider = { id: 'rider-2', role: 'rider' };
const admin = { id: 'admin-1', role: 'admin' };

function baseOrder(overrides = {}) {
  return {
    id: 'order-1',
    status: 'PLACED',
    payment_status: 'pending',
    customer_id: customer.id,
    restaurant_id: restaurant.id,
    assigned_rider_id: null,
    ...overrides,
  };
}

function expectHttpError(fn, code, statusCode, messagePattern) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code);
    if (statusCode) assert.equal(err.statusCode, statusCode);
    if (messagePattern) assert.match(err.message, messagePattern);
    return true;
  });
}

test('JWT: signs, verifies, rejects tampering, wrong secret and expiry', () => {
  const secret = 'unit-test-secret-0123456789';
  const token = signJwt({ sub: 'u1', role: 'customer', name: 'Maya' }, secret, 60);
  const payload = verifyJwt(token, secret);
  assert.equal(payload.sub, 'u1');
  assert.equal(payload.role, 'customer');
  assert.equal(payload.iss, 'tomato');

  const [h, p, s] = token.split('.');
  const tamperedPayload = Buffer.from(JSON.stringify({ ...payload, role: 'admin' })).toString('base64url');
  assert.equal(verifyJwt(`${h}.${tamperedPayload}.${s}`, secret), null);
  assert.equal(verifyJwt(token, 'another-secret-0123456789'), null);
  assert.equal(verifyJwt(token, secret, { nowSeconds: Math.floor(Date.now() / 1000) + 61 }), null);
  assert.equal(verifyJwt('not-a-jwt', secret), null);
});

test('password hashing: verifies correct password and rejects wrong one', async () => {
  const hash = await hashPassword('correct horse battery staple');
  assert.match(hash, /^scrypt\$/);
  assert.equal(await verifyPassword('correct horse battery staple', hash), true);
  assert.equal(await verifyPassword('wrong password', hash), false);
  assert.equal(await verifyPassword('anything', null), false);
});

test('geo helpers: haversine, geohash and deterministic offset', () => {
  const bengaluru = { lat: 12.9716, lng: 77.5946 };
  const oneDegreeNorth = { lat: 13.9716, lng: 77.5946 };
  const distance = haversineMeters(bengaluru, oneDegreeNorth);
  assert.ok(distance > 110_000 && distance < 112_500, `unexpected distance ${distance}`);
  assert.equal(haversineMeters(bengaluru, bengaluru), 0);
  assert.equal(geohashEncode(57.64911, 10.40744, 11).slice(0, 10), 'u4pruydqqv');
  const moved = offsetLatLng(bengaluru.lat, bengaluru.lng, 1000, 90);
  const movedDistance = haversineMeters(bengaluru, moved);
  assert.ok(movedDistance > 990 && movedDistance < 1010, `unexpected moved distance ${movedDistance}`);
});

test('state machine: legal path, payment gate and actor permissions', () => {
  const placedUnpaid = baseOrder();
  expectHttpError(() => authorizeTransition(placedUnpaid, 'ACCEPTED', restaurant), 'PAYMENT_REQUIRED', 409);
  expectHttpError(() => authorizeTransition(placedUnpaid, 'READY', restaurant), 'ILLEGAL_TRANSITION', 409);

  const placedPaid = baseOrder({ payment_status: 'paid' });
  expectHttpError(() => authorizeTransition(placedPaid, 'ACCEPTED', customer), 'FORBIDDEN', 403);
  expectHttpError(() => authorizeTransition(placedPaid, 'ACCEPTED', otherRestaurant), 'FORBIDDEN', 403);
  expectHttpError(() => authorizeTransition(placedPaid, 'ACCEPTED', rider), 'FORBIDDEN', 403);
  assert.deepEqual(authorizeTransition(placedPaid, 'ACCEPTED', restaurant), {});
  assert.deepEqual(authorizeTransition(placedPaid, 'ACCEPTED', admin), {});

  const accepted = { ...placedPaid, status: 'ACCEPTED' };
  expectHttpError(() => authorizeTransition(accepted, 'PICKED_UP', restaurant), 'ILLEGAL_TRANSITION', 409);
  expectHttpError(() => authorizeTransition(accepted, 'READY', customer), 'FORBIDDEN', 403);
  assert.deepEqual(authorizeTransition(accepted, 'READY', restaurant), {});

  const readyUnassigned = { ...accepted, status: 'READY' };
  expectHttpError(() => authorizeTransition(readyUnassigned, 'PICKED_UP', rider), 'NO_RIDER_ASSIGNED', 409);

  const readyAssigned = { ...readyUnassigned, assigned_rider_id: rider.id };
  expectHttpError(() => authorizeTransition(readyAssigned, 'PICKED_UP', otherRider), 'FORBIDDEN', 403);
  expectHttpError(() => authorizeTransition(readyAssigned, 'PICKED_UP', restaurant), 'FORBIDDEN', 403);
  assert.deepEqual(authorizeTransition(readyAssigned, 'PICKED_UP', rider), {});
  assert.deepEqual(authorizeTransition(readyAssigned, 'PICKED_UP', admin), {});

  const pickedUp = { ...readyAssigned, status: 'PICKED_UP' };
  expectHttpError(() => authorizeTransition(pickedUp, 'DELIVERED', otherRider), 'FORBIDDEN', 403);
  expectHttpError(() => authorizeTransition(pickedUp, 'DELIVERED', customer), 'FORBIDDEN', 403);
  assert.deepEqual(authorizeTransition(pickedUp, 'DELIVERED', rider), {});
  assert.deepEqual(authorizeTransition(pickedUp, 'DELIVERED', admin), {});

  assert.deepEqual(ALLOWED_TRANSITIONS.DELIVERED, []);
  assert.deepEqual(ALLOWED_TRANSITIONS.CANCELLED, []);
});

test('state machine: cancellation rules', () => {
  for (const status of ['PLACED', 'ACCEPTED']) {
    const order = baseOrder({ status });
    expectHttpError(() => authorizeTransition(order, 'CANCELLED', rider), 'FORBIDDEN', 403);
    expectHttpError(() => authorizeTransition(order, 'CANCELLED', otherCustomer), 'FORBIDDEN', 403);
    expectHttpError(() => authorizeTransition(order, 'CANCELLED', otherRestaurant), 'FORBIDDEN', 403);
    assert.deepEqual(authorizeTransition(order, 'CANCELLED', customer), {});
    assert.deepEqual(authorizeTransition(order, 'CANCELLED', restaurant), {});
    assert.deepEqual(authorizeTransition(order, 'CANCELLED', admin), {});
  }

  const ready = baseOrder({ status: 'READY', payment_status: 'paid', assigned_rider_id: rider.id });
  expectHttpError(() => authorizeTransition(ready, 'CANCELLED', customer), 'CANCELLATION_NOT_ALLOWED', 409);
  expectHttpError(() => authorizeTransition(ready, 'CANCELLED', rider), 'FORBIDDEN', 403);
  assert.deepEqual(authorizeTransition(ready, 'CANCELLED', restaurant), {});
  assert.deepEqual(authorizeTransition(ready, 'CANCELLED', admin), {});

  for (const status of ['PICKED_UP', 'DELIVERED']) {
    const order = baseOrder({ status, payment_status: 'paid', assigned_rider_id: rider.id });
    expectHttpError(() => authorizeTransition(order, 'CANCELLED', admin), 'ILLEGAL_TRANSITION', 409);
    expectHttpError(() => authorizeTransition(order, 'CANCELLED', customer), 'ILLEGAL_TRANSITION', 409);
  }
  assert.deepEqual(authorizeTransition(baseOrder({ status: 'CANCELLED' }), 'CANCELLED', customer), {
    idempotent: true,
  });
});

test('ETA: deterministic, positive for active orders and responsive to rider movement', () => {
  const now = Date.parse('2026-06-01T10:00:00Z');
  const base = {
    status: 'READY',
    assigned_rider_id: 'rider-1',
    restaurant_lat: 12.9716,
    restaurant_lng: 77.5946,
    delivery_lat: 12.9816,
    delivery_lng: 77.5946,
    restaurant_prep_minutes: 15,
    created_at: new Date(now - 20 * 60_000),
    accepted_at: new Date(now - 15 * 60_000),
    ready_at: new Date(now - 60_000),
  };
  const far = computeEtaSeconds({ ...base, rider_lat: 12.9616, rider_lng: 77.5946 }, {}, now);
  const atRestaurant = computeEtaSeconds({ ...base, rider_lat: 12.9716, rider_lng: 77.5946 }, {}, now);
  const unassigned = computeEtaSeconds({ ...base, assigned_rider_id: null, rider_lat: null, rider_lng: null }, {}, now);
  const pickedUpFar = computeEtaSeconds(
    { ...base, status: 'PICKED_UP', rider_lat: 12.9616, rider_lng: 77.5946 },
    {},
    now,
  );
  const delivered = computeEtaSeconds({ ...base, status: 'DELIVERED', rider_lat: 12.9816, rider_lng: 77.5946 }, {}, now);

  assert.equal(delivered, 0);
  assert.ok(far > atRestaurant, 'rider closer to restaurant should lower ETA');
  assert.ok(unassigned > atRestaurant, 'unassigned READY should include dispatch wait');
  assert.ok(pickedUpFar < far, 'picked up order should drop the restaurant leg');
  assert.ok(atRestaurant >= 60 && atRestaurant < 1800, `sensible ETA expected, got ${atRestaurant}`);
  assert.equal(far % 5, 0);
});

test('delay classifier: deterministic explanations from timestamps', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  const config = { riderOfflineSeconds: 60, defaultPrepMinutes: 15, defaultPromiseMinutes: 45 };
  const base = {
    id: 'order-1',
    status: 'READY',
    payment_status: 'paid',
    promised_at: new Date(now + 30 * 60_000),
    created_at: new Date(now - 25 * 60_000),
    accepted_at: new Date(now - 20 * 60_000),
    ready_at: new Date(now - 5 * 60_000),
    assigned_at: null,
    assigned_rider_id: null,
    picked_up_at: null,
    delivered_at: null,
    canceled_at: null,
    restaurant_prep_minutes: 15,
    restaurant_lat: 12.97,
    restaurant_lng: 77.59,
    delivery_lat: 12.98,
    delivery_lng: 77.59,
    rider_lat: null,
    rider_lng: null,
    rider_last_seen_at: null,
    pending_offers: 0,
    expired_offers: 0,
    online_riders_near_restaurant: 3,
  };

  const noRider = classifyDelay(base, config, now);
  assert.equal(noRider.is_late, false);
  assert.equal(noRider.primary_reason.code, 'NO_RIDER_AVAILABLE');
  assert.equal(noRider.primary_reason.severity, 'high');

  const expired = classifyDelay({ ...base, expired_offers: 2, online_riders_near_restaurant: 0 }, config, now);
  const codes = expired.reasons.map((r) => r.code);
  assert.ok(codes.includes('NO_RIDER_AVAILABLE'));
  assert.ok(codes.includes('RIDERS_NOT_RESPONDING'));
  assert.ok(codes.includes('NO_ONLINE_RIDERS_NEARBY'));

  const late = classifyDelay({ ...base, promised_at: new Date(now - 10 * 60_000) }, config, now);
  assert.equal(late.is_late, true);
  assert.equal(late.minutes_late, 10);
  assert.equal(late.primary_reason.code, 'NO_RIDER_AVAILABLE');

  const unpaid = classifyDelay({ ...base, status: 'PLACED', payment_status: 'pending', created_at: new Date(now - 8 * 60_000) }, config, now);
  assert.equal(unpaid.primary_reason.code, 'PAYMENT_PENDING');

  const slowKitchen = classifyDelay(
    { ...base, status: 'ACCEPTED', accepted_at: new Date(now - 35 * 60_000), ready_at: null },
    config,
    now,
  );
  assert.equal(slowKitchen.primary_reason.code, 'RESTAURANT_PREPARATION_DELAY');

  const riderOffline = classifyDelay(
    {
      ...base,
      assigned_rider_id: 'rider-1',
      assigned_at: new Date(now - 3 * 60_000),
      ready_at: new Date(now - 3 * 60_000),
      rider_last_seen_at: new Date(now - 120_000),
      rider_lat: 12.971,
      rider_lng: 77.591,
    },
    config,
    now,
  );
  assert.equal(riderOffline.primary_reason.code, 'RIDER_OFFLINE');
  assert.equal(riderOffline.primary_reason.severity, 'high');

  const onTrack = classifyDelay(
    { ...base, status: 'PLACED', created_at: new Date(now - 30_000), accepted_at: null, ready_at: null },
    config,
    now,
  );
  assert.equal(onTrack.primary_reason.code, 'ON_TRACK');
  assert.equal(onTrack.is_late, false);
  assert.deepEqual(onTrack.reasons, []);

  const deliveredLate = classifyDelay(
    {
      ...base,
      status: 'DELIVERED',
      assigned_rider_id: 'rider-1',
      assigned_at: new Date(now - 50 * 60_000),
      picked_up_at: new Date(now - 40 * 60_000),
      delivered_at: new Date(now - 5 * 60_000),
      promised_at: new Date(now - 15 * 60_000),
    },
    config,
    now,
  );
  assert.equal(deliveredLate.is_late, true);
  assert.equal(deliveredLate.primary_reason.code, 'LATE_DELIVERY');

  const cancelled = classifyDelay({ ...base, status: 'CANCELLED', canceled_at: new Date(now) }, config, now);
  assert.equal(cancelled.is_late, false);
  assert.equal(cancelled.primary_reason.code, 'ORDER_CANCELLED');
});

test('support intent classification and surge multiplier', () => {
  assert.equal(classifyIntent('Where is my order?'), 'where_is_my_order');
  assert.equal(classifyIntent('where is my food'), 'where_is_my_order');
  assert.equal(classifyIntent('Why is my order late?'), 'why_late');
  assert.equal(classifyIntent('why is it delayed?'), 'why_late');
  assert.equal(classifyIntent('what is the meaning of life'), 'unknown');
  assert.equal(classifyIntent(''), 'unknown');
  assert.equal(multiplierFor(0, 0), 1);
  assert.equal(multiplierFor(4, 4), 1);
  assert.equal(multiplierFor(8, 2), 1.75);
  assert.equal(multiplierFor(100, 0), 3);
});

test('webhook signature verification: valid, forged, malformed, stale timestamp', async () => {
  const crypto = await import('node:crypto');
  const secret = 'whsec_unit_test';
  const rawBody = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'o', amount: 10 } });
  const now = 1_800_000_000;
  const signature = crypto.createHmac('sha256', secret).update(`${now}.${rawBody}`).digest('hex');
  const header = `t=${now},v1=${signature}`;
  assert.deepEqual(parseSignatureHeader(header), { timestamp: String(now), signatures: [signature] });
  assert.deepEqual(verifyWebhookSignature({ rawBody, signatureHeader: header, secret, nowSeconds: now }), {
    timestamp: now,
  });
  expectHttpError(
    () => verifyWebhookSignature({ rawBody, signatureHeader: `t=${now},v1=${'0'.repeat(64)}`, secret, nowSeconds: now }),
    'WEBHOOK_SIGNATURE_INVALID',
    401,
  );
  expectHttpError(
    () => verifyWebhookSignature({ rawBody: rawBody + ' ', signatureHeader: header, secret, nowSeconds: now }),
    'WEBHOOK_SIGNATURE_INVALID',
    401,
  );
  expectHttpError(
    () => verifyWebhookSignature({ rawBody, signatureHeader: header, secret, nowSeconds: now + 301 }),
    'WEBHOOK_TIMESTAMP_EXPIRED',
    401,
  );
  expectHttpError(
    () => verifyWebhookSignature({ rawBody, signatureHeader: 'nonsense', secret, nowSeconds: now }),
    'WEBHOOK_SIGNATURE_INVALID',
    401,
  );
});

test('batch route: pickup both orders first, then nearest drop-off', () => {
  const route = buildBatchRoute({
    riderLocation: { lat: 12.97, lng: 77.59 },
    capacity: 2,
    orders: [
      {
        id: 'order-a',
        status: 'READY',
        restaurant: { name: 'Kitchen A', lat: 12.971, lng: 77.59 },
        delivery: { address: 'A', lat: 12.981, lng: 77.59 },
      },
      {
        id: 'order-b',
        status: 'READY',
        restaurant: { name: 'Kitchen B', lat: 12.972, lng: 77.59 },
        delivery: { address: 'B', lat: 12.975, lng: 77.59 },
      },
    ],
  });
  assert.equal(route.batch_size, 2);
  assert.equal(route.batched, true);
  assert.equal(route.stops.length, 4);
  assert.deepEqual(route.stops.map((s) => s.type), ['pickup', 'pickup', 'dropoff', 'dropoff']);
  // A is the nearer restaurant; B's drop-off (12.975) is nearer than A's (12.981).
  assert.equal(route.stops[0].order_id, 'order-a');
  assert.equal(route.stops[1].order_id, 'order-b');
  assert.equal(route.stops[2].order_id, 'order-b');
  assert.equal(route.stops[3].order_id, 'order-a');
  assert.ok(route.total_distance_m > 0);
  assert.equal(route.stops[3].cumulative_distance_m, route.total_distance_m);

  const single = buildBatchRoute({
    riderLocation: { lat: 12.97, lng: 77.59 },
    orders: [
      {
        id: 'order-c',
        status: 'PICKED_UP',
        restaurant: { name: 'Kitchen C', lat: 12.971, lng: 77.59 },
        delivery: { address: 'C', lat: 12.981, lng: 77.59 },
      },
    ],
  });
  assert.deepEqual(single.stops.map((s) => s.type), ['dropoff']);
  assert.equal(single.batched, false);
});

test('config: production requires secrets; defaults are dev-only', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production' }),
    /Invalid production configuration/,
  );
  const config = loadConfig({
    NODE_ENV: 'production',
    JWT_SECRET: 'a-strong-production-secret',
    PAYMENT_WEBHOOK_SECRET: 'whsec_live',
    DATABASE_URL: 'postgres://user:pass@db.example.com/tomato',
  });
  assert.equal(config.isProduction, true);
  assert.equal(config.offerTimeoutSeconds, 30);
  assert.equal(config.riderOfflineSeconds, 60);
  assert.equal(config.enableEvalActors, false);

  const dev = loadConfig({ NODE_ENV: 'development' });
  assert.equal(dev.offerTimeoutSeconds, 30);
  assert.equal(dev.workerConcurrency, 4);
});
