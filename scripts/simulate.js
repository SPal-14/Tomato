#!/usr/bin/env node
/**
 * Tomato load simulator (G2).
 *
 * Default run creates 100 moving riders and 200 orders, drives each order
 * through payment -> ACCEPTED -> READY, lets real riders poll `/offers` and
 * accept, then PICKED_UP -> DELIVERED. It checks for double assignment and
 * capacity violations using only the public API.
 *
 * Usage:
 *   PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
 *   node scripts/simulate.js --base-url http://localhost:3000 --orders 300 --riders 100 --duration 120
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import { offsetLatLng, geohashEncode } from '../src/lib/geo.js';

function parseArgs(argv) {
  const args = {
    baseUrl: process.env.BASE_URL || 'http://127.0.0.1:3000',
    orders: 200,
    riders: 100,
    restaurants: 10,
    customers: 20,
    capacity: 2,
    nearLat: 12.9716,
    nearLng: 77.5946,
    duration: 0,
    pollMs: 350,
    pingIntervalMs: 5000,
    pickupDelayMs: 250,
    deliveryDelayMs: 650,
    concurrency: 16,
    timeoutSeconds: 180,
    webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    const map = {
      'base-url': ['baseUrl', 'string'],
      orders: ['orders', 'int'],
      riders: ['riders', 'int'],
      restaurants: ['restaurants', 'int'],
      customers: ['customers', 'int'],
      capacity: ['capacity', 'int'],
      'near-lat': ['nearLat', 'float'],
      'near-lng': ['nearLng', 'float'],
      duration: ['duration', 'float'],
      'poll-ms': ['pollMs', 'int'],
      'ping-interval-ms': ['pingIntervalMs', 'int'],
      'pickup-delay-ms': ['pickupDelayMs', 'int'],
      'delivery-delay-ms': ['deliveryDelayMs', 'int'],
      concurrency: ['concurrency', 'int'],
      'timeout-seconds': ['timeoutSeconds', 'int'],
      'webhook-secret': ['webhookSecret', 'string'],
      quiet: ['quiet', 'bool'],
    };
    const spec = map[key];
    if (!spec) continue;
    const [prop, type] = spec;
    args[prop] = type === 'int' ? Number.parseInt(value, 10) : type === 'float' ? Number.parseFloat(value) : type === 'bool' ? value !== 'false' : value;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`Tomato simulator

Options:
  --base-url <url>            Target deployment (default ${args.baseUrl})
  --orders <n>                Orders to create (default ${args.orders})
  --riders <n>                Riders to create (default ${args.riders})
  --restaurants <n>           Restaurants (default ${args.restaurants})
  --customers <n>             Customers (default ${args.customers})
  --capacity <n>              Rider capacity (default ${args.capacity})
  --near-lat <lat>            City centre latitude (default ${args.nearLat})
  --near-lng <lng>            City centre longitude (default ${args.nearLng})
  --duration <seconds>        Pace order creation over this window; 0 = burst (default 0)
  --poll-ms <ms>              Rider offer poll interval (default ${args.pollMs})
  --ping-interval-ms <ms>     Rider movement ping interval (default ${args.pingIntervalMs})
  --pickup-delay-ms <ms>      Delay before PICKED_UP (default ${args.pickupDelayMs})
  --delivery-delay-ms <ms>    Delay before DELIVERED (default ${args.deliveryDelayMs})
  --concurrency <n>           Order producer concurrency (default ${args.concurrency})
  --timeout-seconds <s>       Maximum wait for deliveries (default ${args.timeoutSeconds})
  --webhook-secret <secret>   Payment webhook secret (default env PAYMENT_WEBHOOK_SECRET or test value)
  --quiet                     Only print errors / final OK`);
  process.exit(0);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const startTime = Date.now();
let requestCount = 0;

function log(...parts) {
  if (!args.quiet) console.log(...parts);
}

async function rawRequest(method, path, { token, body, rawBody, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    finalHeaders['Content-Type'] = 'application/json';
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    requestCount += 1;
    const res = await fetch(args.baseUrl + path, { method, headers: finalHeaders, body: payload });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const retryAfter = Number(res.headers.get('retry-after')) || 0;
      await sleep(Math.max(retryAfter * 1000, 100 * 2 ** attempt));
      continue;
    }
    return { status: res.status, body: json, text, headers: res.headers };
  }
  throw new Error('unreachable');
}

function signWebhook(rawBody, timestamp) {
  const signature = crypto.createHmac('sha256', args.webhookSecret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]);
}

const metrics = {
  ordersAttempted: 0,
  ordersCreated: 0,
  ordersPaid: 0,
  ordersReady: 0,
  ordersAccepted: 0,
  ordersPickedUp: 0,
  ordersDelivered: 0,
  failedOrders: 0,
  doubleAssignments: 0,
  capacityViolations: 0,
  acceptConflicts: 0,
  acceptConflictCodes: {},
  retriesOrErrors: 0,
};
const failures = [];
const orderState = new Map(); // orderId -> { index, customer, restaurant, readyAt, acceptedAt, ... }
const assignmentByOrder = new Map(); // orderId -> riderId (first successful accept)
const offerIdsAccepted = new Set();
const activeByRider = new Map(); // riderId -> active assignments
const acceptedByRider = new Map();
let deliveredExpected = 0;

function fail(message, extra = {}) {
  metrics.failedOrders += 1;
  failures.push({ message, ...extra });
  if (!args.quiet) console.error('FAIL', message, extra);
}

const runId = crypto.randomUUID().slice(0, 8);

async function main() {
  log(`Tomato simulator run=${runId}`);
  log(
    `target=${args.baseUrl} orders=${args.orders} riders=${args.riders} capacity=${args.capacity} restaurants=${args.restaurants} customers=${args.customers} duration=${args.duration || 'burst'}s`,
  );

  const health = await rawRequest('GET', '/api/health');
  if (health.status !== 200) throw new Error(`Health check failed: ${health.status} ${health.text}`);

  const actorsRes = await rawRequest('POST', '/api/eval/actors', {
    body: {
      riders: args.riders,
      restaurants: args.restaurants,
      customers: args.customers,
      near: { lat: args.nearLat, lng: args.nearLng },
      rider_capacity: args.capacity,
    },
  });
  if (actorsRes.status !== 201) {
    throw new Error(`Could not create eval actors (is ENABLE_EVAL_ACTORS=true?): ${actorsRes.status} ${actorsRes.text}`);
  }
  const { riders, restaurants, customers } = actorsRes.body;
  log(`actors created: ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  let stop = false;

  // -----------------------------------------------------------------------
  // Moving riders: each rider pings every 5s (default) and drifts 35m per ping.
  // -----------------------------------------------------------------------
  const pingers = riders.map((rider, index) => {
    let step = 0;
    const ping = async () => {
      step += 1;
      const point = offsetLatLng(rider.lat, rider.lng, 35 + (index % 5) * 12, (index * 47 + step * 23) % 360);
      return rawRequest('POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: point.lat, lng: point.lng, speed_mps: 4.5 + (index % 4), heading: (index * 47 + step * 23) % 360 },
      });
    };
    return (async () => {
      while (!stop) {
        const started = Date.now();
        try {
          await ping();
        } catch (err) {
          metrics.retriesOrErrors += 1;
        }
        const wait = Math.max(0, args.pingIntervalMs - (Date.now() - started));
        const until = Date.now() + wait;
        while (!stop && Date.now() < until) await sleep(Math.min(250, until - Date.now()));
      }
    })();
  });

  // -----------------------------------------------------------------------
  // Riders: poll offers, accept, then pick up and deliver.
  // -----------------------------------------------------------------------
  async function runOrderLifecycle(orderId, rider) {
    await sleep(args.pickupDelayMs);
    const pickup = await rawRequest('POST', `/api/orders/${orderId}/status`, {
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    if (pickup.status !== 200) {
      metrics.acceptConflicts += 1;
      fail('pickup failed', { orderId, status: pickup.status, code: pickup.body?.error?.code });
      return;
    }
    const state = orderState.get(orderId);
    if (state && !state.pickedUpAt) state.pickedUpAt = Date.now();
    metrics.ordersPickedUp += 1;

    await sleep(args.deliveryDelayMs);
    const deliver = await rawRequest('POST', `/api/orders/${orderId}/status`, {
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    if (deliver.status !== 200) {
      metrics.acceptConflicts += 1;
      fail('delivery failed', { orderId, status: deliver.status, code: deliver.body?.error?.code });
      return;
    }
    if (state && !state.deliveredAt) state.deliveredAt = Date.now();
    metrics.ordersDelivered += 1;
    const active = (activeByRider.get(rider.id) || 1) - 1;
    activeByRider.set(rider.id, Math.max(0, active));
  }

  const pollers = riders.map(async (rider) => {
    while (!stop) {
      const started = Date.now();
      try {
        const res = await rawRequest('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
        if (res.status === 200 && Array.isArray(res.body.offers) && res.body.offers.length > 0) {
          for (const offer of res.body.offers) {
            if (stop) break;
            if (offerIdsAccepted.has(offer.offer_id)) continue;
            const accept = await rawRequest(
              'POST',
              `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              { token: rider.token },
            );
            if (accept.status === 200) {
              offerIdsAccepted.add(offer.offer_id);
              const orderId = offer.order_id;
              const acceptedAt = Date.now();
              metrics.ordersAccepted += 1;
              acceptedByRider.set(rider.id, (acceptedByRider.get(rider.id) || 0) + 1);
              const active = (activeByRider.get(rider.id) || 0) + 1;
              activeByRider.set(rider.id, active);
              if (active > args.capacity) {
                metrics.capacityViolations += 1;
                fail('capacity exceeded', { riderId: rider.id, active, capacity: args.capacity });
              }
              const prior = assignmentByOrder.get(orderId);
              if (prior && prior !== rider.id) {
                metrics.doubleAssignments += 1;
                fail('double assignment detected', { orderId, firstRider: prior, secondRider: rider.id });
              } else {
                assignmentByOrder.set(orderId, rider.id);
              }
              const state = orderState.get(orderId);
              if (state && !state.acceptedAt) state.acceptedAt = acceptedAt;
              // Fire-and-forget lifecycle; rider loop continues and may accept
              // a second order up to capacity.
              runOrderLifecycle(orderId, rider).catch((err) => fail('lifecycle error', { orderId, error: err.message }));
            } else if (accept.status === 409) {
              // Lost a timeout race or hit capacity: expected under contention.
              const code = accept.body?.error?.code || 'UNKNOWN';
              if (code !== 'OFFER_EXPIRED') {
                metrics.acceptConflicts += 1;
                metrics.acceptConflictCodes[code] = (metrics.acceptConflictCodes[code] || 0) + 1;
              }
            } else {
              metrics.acceptConflicts += 1;
              fail('accept error', { orderId: offer.order_id, status: accept.status, code: accept.body?.error?.code });
            }
          }
        }
      } catch (err) {
        metrics.retriesOrErrors += 1;
      }
      const wait = Math.max(0, args.pollMs - (Date.now() - started));
      if (wait > 0) await sleep(wait);
    }
  });

  // -----------------------------------------------------------------------
  // Order producer: create → signed payment webhook → ACCEPTED → READY.
  // -----------------------------------------------------------------------
  const ratePerSecond = args.duration > 0 ? args.orders / args.duration : 0;
  let nextIndex = 0;

  async function produceOrder(index) {
    const startedAt = Date.now();
    if (ratePerSecond > 0) {
      const targetStart = startTime + (index / ratePerSecond) * 1000;
      const wait = targetStart - Date.now();
      if (wait > 0) await sleep(wait);
    }
    metrics.ordersAttempted += 1;
    const customer = customers[index % customers.length];
    const restaurant = restaurants[index % restaurants.length];
    const total = Math.round((8 + ((index * 37) % 45) + (index % 3) * 0.5) * 100) / 100;
    const key = `sim-${runId}-${index}`;

    const created = await rawRequest('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': key },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: `Sim Meal ${index % 7}`, quantity: 1, price: total }],
        total,
        delivery_lat: customer.lat,
        delivery_lng: customer.lng,
        delivery_address: customer.address || `Sim address ${index}`,
      },
    });
    if (![200, 201].includes(created.status) || !created.body?.id) {
      fail('order create failed', { index, status: created.status, code: created.body?.error?.code });
      return;
    }
    const order = created.body;
    orderState.set(order.id, { index, customer, restaurant, readyAt: null, acceptedAt: null, createdAt: Date.now() });
    metrics.ordersCreated += 1;

    const eventRaw = JSON.stringify({
      id: `evt_sim_${runId}_${index}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const paid = await rawRequest('POST', '/api/payments/webhook', {
      rawBody: eventRaw,
      headers: { 'X-Signature': signWebhook(eventRaw, timestamp) },
    });
    if (paid.status !== 200) {
      fail('payment failed', { index, orderId: order.id, status: paid.status, code: paid.body?.error?.code });
      return;
    }
    metrics.ordersPaid += 1;

    const accepted = await rawRequest('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    if (accepted.status !== 200) {
      fail('restaurant accept failed', { index, orderId: order.id, status: accepted.status, code: accepted.body?.error?.code });
      return;
    }
    const ready = await rawRequest('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (ready.status !== 200) {
      fail('restaurant ready failed', { index, orderId: order.id, status: ready.status, code: ready.body?.error?.code });
      return;
    }
    const state = orderState.get(order.id);
    state.readyAt = Date.now();
    state.readyRequestStartedAt = startedAt;
    metrics.ordersReady += 1;
  }

  async function producerWorker() {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= args.orders) return;
      try {
        await produceOrder(index);
      } catch (err) {
        fail('producer error', { index, error: err.message });
      }
    }
  }

  const progressTimer = setInterval(() => {
    if (args.quiet) return;
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    log(
      `[${elapsed}s] created=${metrics.ordersCreated}/${args.orders} ready=${metrics.ordersReady} accepted=${metrics.ordersAccepted} delivered=${metrics.ordersDelivered} requests=${requestCount}`,
    );
  }, 2000);
  progressTimer.unref?.();

  log('starting producer, rider pollers and movement pingers...');
  await Promise.all(Array.from({ length: Math.max(1, args.concurrency) }, () => producerWorker()));
  log(`all ${args.orders} order requests finished in ${((Date.now() - startTime) / 1000).toFixed(2)}s; waiting for deliveries...`);

  const deadline = Date.now() + args.timeoutSeconds * 1000;
  while (metrics.ordersDelivered < args.orders && Date.now() < deadline) {
    await sleep(200);
  }

  stop = true;
  await Promise.allSettled([...pollers, ...pingers]);
  clearInterval(progressTimer);

  // Give any in-flight lifecycle timers a brief moment to settle, then verify
  // every order's final state through the public API.
  await sleep(300);
  const finalErrors = [];
  let deliveredOk = 0;
  let assignedOk = 0;
  for (const [orderId, state] of orderState) {
    const res = await rawRequest('GET', `/api/orders/${orderId}`, { token: state.customer.token });
    if (res.status !== 200) {
      finalErrors.push({ orderId, error: `GET ${res.status}` });
      continue;
    }
    if (res.body.status === 'DELIVERED') deliveredOk += 1;
    else finalErrors.push({ orderId, status: res.body.status });
    if (res.body.assigned_rider_id) assignedOk += 1;
    else finalErrors.push({ orderId, error: 'no assigned rider' });
  }

  const readyLatencies = [];
  const acceptLatencies = [];
  for (const state of orderState.values()) {
    if (state.readyAt) readyLatencies.push(state.readyAt - state.readyRequestStartedAt);
    if (state.acceptedAt && state.readyAt) acceptLatencies.push(state.acceptedAt - state.readyAt);
  }

  const elapsedSeconds = (Date.now() - startTime) / 1000;
  const summary = {
    run_id: runId,
    elapsed_seconds: round(elapsedSeconds),
    requests: requestCount,
    orders_requested: args.orders,
    riders: args.riders,
    capacity_per_rider: args.capacity,
    ...metrics,
    delivered_confirmed_via_api: deliveredOk,
    assigned_confirmed_via_api: assignedOk,
    double_assignments: metrics.doubleAssignments,
    capacity_violations: metrics.capacityViolations,
    ready_latency_ms_p50: percentile(readyLatencies, 50),
    ready_latency_ms_p95: percentile(readyLatencies, 95),
    accept_latency_ms_p50: percentile(acceptLatencies, 50),
    accept_latency_ms_p95: percentile(acceptLatencies, 95),
    failed_orders: metrics.failedOrders,
    final_state_errors: finalErrors,
    sample_failures: failures.slice(0, 5),
  };

  if (!args.quiet) {
    console.log('\n=== Simulation summary ===');
    console.log(JSON.stringify(summary, null, 2));
  }

  const ok =
    metrics.doubleAssignments === 0 &&
    metrics.capacityViolations === 0 &&
    deliveredOk === orderState.size &&
    orderState.size === args.orders;
  if (!ok) {
    console.error('\nSimulation FAILED its invariants.');
    process.exitCode = 1;
  } else {
    console.log(`\nOK: ${deliveredOk}/${args.orders} orders delivered, 0 double assignments, 0 capacity violations.`);
  }
}

function round(value) {
  return Math.round(value * 100) / 100;
}

main().catch((err) => {
  console.error('Simulation crashed:', err);
  process.exitCode = 1;
});
