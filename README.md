# Tomato — Food Delivery Backend

A production-shaped backend for Tomato: customers place orders, restaurants accept and mark them ready, an **asynchronous dispatch worker** offers each READY order to the nearest available rider, riders accept within 30 seconds from their phone, and customers watch the rider move live with an updating ETA.

One deployable, clear modules, PostgreSQL-backed durability, and no dispatch work inside HTTP requests.

| | |
|---|---|
| **Live API** | <!-- LIVE_URL -->_to be added after deployment_ |
| **OpenAPI docs** | [`/docs`](http://localhost:3000/docs) (Swagger-style HTML) and [`/openapi.json`](http://localhost:3000/openapi.json) |
| **Health** | `GET /api/health` |
| **Architecture** | [ARCHITECTURE.md](ARCHITECTURE.md) |

---

## Evaluation quick reference

Set these on the deployment:

| Variable | Value |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (PostgreSQL 14+; `cube` + `earthdistance` contrib extensions) |
| `JWT_SECRET` | long random string (required in production) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` for the evaluation environment |
| `ENABLE_EVAL_ACTORS` | `true` (enables `POST /api/eval/actors`) |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` | optional admin login |
| `SEED_DEMO` / `DEMO_PASSWORD` | optional demo customer/restaurant/rider logins |

Required contract endpoints (all implemented exactly):

| Method & path | Who | Notes |
|---|---|---|
| `POST /api/orders` | customer | Requires `Idempotency-Key` header. Returns order JSON with `id`, `status`, `total` (plus more). |
| `POST /api/orders/:id/status` | restaurant / rider / customer / admin per transition | Body `{ "status": "ACCEPTED" }` (also accepts `"to"`). Amount-free; payment gate enforced. |
| `POST /api/riders/:id/location` | rider (self) or admin | Body `{ "lat": …, "lng": … }`. Every ping refreshes online status and live ETA. |
| `POST /api/riders/:id/offers/:offerId/accept` | rider (self) | Atomic, capacity-safe, timeout-safe accept. |
| `GET /api/orders/:id` | owning customer, owning restaurant, assigned rider, admin | Order JSON. |
| `GET /api/orders/:id/track` | same as above (or `?token=<JWT>`) | **SSE** stream. `Accept: application/json` returns a one-shot snapshot. |
| `GET /api/riders/:id/offers` | rider (self) or admin | `{ "offers": [{ "offer_id", "order_id", … }] }` — only pending, unexpired offers. |
| `POST /api/eval/actors` | public when `ENABLE_EVAL_ACTORS=true`, else 404 | Returns `{ riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}] }`. |
| `POST /api/payments/webhook` | HMAC signature | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. |
| `POST /api/support/ask` | any authenticated role | Grounded tool-calling support agent. |
| `GET /docs` | public | OpenAPI documentation UI. |

**Eval actor note:** riders created through `/api/eval/actors` receive an initial live location around `near`, so they are immediately online (and go offline after 60 silent seconds, like any rider). Send `POST /api/riders/:id/location` to move them; each actor object also includes `lat`/`lng` as a convenience.

---

## What is implemented

- **M1 Auth & roles** — HS256 JWTs, four roles (`customer`, `restaurant`, `rider`, `admin`), registration/login/me, scrypt password hashing, role guards, field-level input validation, one error envelope everywhere: `{ "error": { "code", "message", "details"?, "request_id" } }`. Public production registration is customer-only by default; business roles require protected provisioning.
- **M2 Order state machine & idempotency** — strict transitions, actor rules, payment gate, cancellation rules, audit history, `Idempotency-Key` creation (same key + same body replays; same key + different body is `409 IDEMPOTENCY_KEY_REUSED`; concurrent retries create one order).
- **M3 Rider locations** — single-statement UPSERT into one live row per rider + optional append-only history, GiST `ll_to_earth` index for nearest queries, geohash cells, 60-second offline rule applied in every dispatch/ETA/status read.
- **M4 Async dispatch** — PostgreSQL durable queue, worker loops decoupled from HTTP, nearest online rider in a 5 km radius, 30-second offers, handoff to the next rider on timeout, hard guarantees against double assignment and capacity overflow under parallel dispatches.
- **M5 Live tracking** — SSE with an initial snapshot, `rider.assigned`, `order.updated`, and `rider.location` events; ETA recomputed from real coordinates on every rider ping and status change.
- **M6 Payments** — raw-body HMAC verification, ±300 s timestamp window, event-id idempotency ledger, concurrent duplicate safety, amount check, and `PLACED → ACCEPTED` blocked until payment is `paid`.
- **M7 Grounded AI support** — `POST /api/support/ask` answers “where is my order?” and “why is my late?” through real data tools (`get_order_status`, `get_rider_location`, `classify_delay`, `find_latest_order`, `list_my_orders`); returns its tool trace; ops delay classification at `GET /api/ops/delays`. An optional LLM layer can only rephrase a grounded draft; the default path has no external dependency.
- **G1 Dispatch race tests** — integration tests for stale-offer-vs-new-offer races, parallel accepts under rider capacity, idempotent retries, timeouts, offline riders (see `test/dispatch.test.js`).
- **G2 Simulator** — `scripts/simulate.js`: 100 moving riders + 200 orders by default; drives the full lifecycle through the public API and verifies zero double assignments and zero capacity violations.
- **Bonus — batching** — a rider with capacity 2 can carry two active orders; `GET /api/riders/:id/route` returns one nearest-neighbour batched route (pickups first, then drop-offs).
- **Bonus — surge-aware assignment** — live local demand/supply multiplier (1.0–3.0×) per 5 km area; raises queue priority and attaches a rider bonus to offers; exposed in `GET /api/ops/surge` and ops overview.
- **Bonus — rate limiting** — per-token / per-IP fixed-window limiter with `429 RATE_LIMITED`, `Retry-After` and `X-RateLimit-*` headers.

---

## Architecture at a glance

```mermaid
flowchart LR
  C[Customer app] -->|REST + SSE| API[Fastify API]
  R[Restaurant app] -->|REST| API
  D[Rider app] -->|REST pings/offers/accept| API
  P[Payment provider] -->|signed webhook| API
  O[Ops / support] -->|REST| API

  subgraph One Deployable
    API --> AUTH[JWT auth / RBAC / validation / rate limit]
    API --> ORD[Orders + state machine]
    API --> RID[Riders + location store]
    API --> PAY[Payments webhook]
    API --> SUP[Support agent + tools]
    API --> TRK[Tracking + ETA + SSE hub]
    API --> Q[(Queue enqueue in same TX)]
    W[DispatchWorker loops] -->|FOR UPDATE SKIP LOCKED| Q
    W --> DISP[Nearest rider + offer + timeout handoff]
    DISP --> Q
    RID --> HUB[TrackingHub]
    ORD --> HUB
    DISP --> HUB
  end

  ORD --> PG[(PostgreSQL 14+)]
  Q --> PG
  RID --> PG
  PAY --> PG
  SUP --> PG
  W --> PG
  HUB -->|SSE| C
```

Detailed diagrams, data model, lock ordering, capacity math and trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

**Stack:** Node.js 20+ (ES modules, no build step), Fastify 5, PostgreSQL (`pg`), built-in `crypto` for JWT/HMAC/scrypt, plain SSE. Runtime dependencies: `fastify`, `pg`, `dotenv`. Tests use Node’s built-in test runner and `fetch`.

---

## Quick start

### Option A — Docker Compose (one command)

```bash
cp .env.example .env          # optional: compose has safe local defaults
docker compose up --build
curl http://localhost:3000/api/health
open http://localhost:3000/docs
```

Compose starts `postgres:16-alpine` and the app, including migrations and seeding. The default webhook secret in compose is the evaluation value `whsec_aiopen_r2_test`.

### Option B — Local Node + PostgreSQL

Requirements: Node.js ≥ 20, PostgreSQL ≥ 14 with contrib modules `cube` and `earthdistance` (included in standard PostgreSQL packages and most managed Postgres providers).

```bash
# 1. Create a database (any Postgres you can reach)
createdb tomato

# 2. Configure
cp .env.example .env
# edit DATABASE_URL, JWT_SECRET, PAYMENT_WEBHOOK_SECRET (use whsec_aiopen_r2_test for eval),
# SEED_ADMIN_PASSWORD, DEMO_PASSWORD

# 3. Install and run
npm ci
npm run migrate     # also runs automatically on boot
npm start           # API + dispatch worker in one process
```

The server applies migrations and idempotent seed accounts on boot. Data lives in PostgreSQL; restarting the process is safe.

### Useful commands

```bash
npm test                         # all unit + integration tests (needs a test Postgres)
npm run test:unit                # pure unit tests, no database
npm run check                    # syntax check every JS file + OpenAPI sanity
npm run migrate                  # apply SQL migrations
npm run simulate                 # G2 simulator (defaults: 200 orders, 100 riders)
```

For tests, create a separate database and optionally override `TEST_DATABASE_URL` (default `postgres://postgres@127.0.0.1:55432/tomato_test` — adjust to your Postgres port):

```bash
createdb tomato_test
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/tomato_test npm test
```

---

## Environment variables

All variables are read in [`src/config.js`](src/config.js); [`.env.example`](.env.example) lists them with placeholders.

| Group | Variables | Defaults / notes |
|---|---|---|
| Runtime | `NODE_ENV`, `PORT`, `HOST`, `LOG_LEVEL`, `TRUST_PROXY` | `development`, `3000`, `0.0.0.0`, `info`; `trustProxy` defaults to true in production |
| Database | `DATABASE_URL`, `DATABASE_SSL`, `PG_POOL_MAX`, `PG_STATEMENT_TIMEOUT_MS` | `20` pool connections, 15 s statement timeout |
| Auth | `JWT_SECRET`, `JWT_TTL_SECONDS` | Production requires `JWT_SECRET` ≥ 16 chars; dev uses a throwaway fallback |
| Payments | `PAYMENT_WEBHOOK_SECRET`, `WEBHOOK_TOLERANCE_SECONDS` | Production requires secret; tolerance `300` s |
| Eval | `ENABLE_EVAL_ACTORS` | `false`; set `true` for evaluation |
| Worker | `WORKER_ENABLED`, `WORKER_CONCURRENCY`, `WORKER_POLL_MS`, `WORKER_LEASE_SECONDS`, `WORKER_MAX_ATTEMPTS` | `true`, `4`, `500` ms, `60` s, `5` |
| Dispatch | `RIDER_OFFLINE_SECONDS`, `OFFER_TIMEOUT_SECONDS`, `DISPATCH_RADIUS_M`, `DISPATCH_RETRY_MS`, `DISPATCH_REOFFER_COOLDOWN_SECONDS` | `60`, `30`, `5000` m, `1000` ms, `120` s |
| Locations | `LOCATION_HISTORY_ENABLED` | `true` |
| Orders | `DEFAULT_CURRENCY`, `DEFAULT_PROMISE_MINUTES`, `DEFAULT_PREP_MINUTES`, `BASE_DELIVERY_FEE`, `DEFAULT_CITY_LAT/LNG` | `USD`, `45`, `15`, `2`, Bengaluru |
| Rate limit | `RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_{AUTH,EVAL,WEBHOOK,LOCATION,OFFERS,ORDERS,STATUS,SUPPORT,GENERAL}_MAX` | Generous defaults, e.g. location 240/min per rider token, offers 3000/min per rider token |
| Seed | `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_DEMO`, `DEMO_PASSWORD` | Seed only when set; never overwrites existing passwords |
| Support LLM (optional) | `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_TIMEOUT_MS` | Empty key = deterministic grounded agent (default) |

**Production validation:** boot fails fast when `NODE_ENV=production` and `JWT_SECRET` (≥ 16 chars), `PAYMENT_WEBHOOK_SECRET`, or `DATABASE_URL` is missing.

---

## Test logins

Seeded on boot when the corresponding env vars are set (the local `.env` and `docker-compose.yml` use these values; change them for any real deployment):

| Role | Email | Password |
|---|---|---|
| Admin | `admin@tomato.local` | `TomatoAdmin!2026` |
| Customer | `customer@tomato.local` | `TomatoDemo!2026` |
| Restaurant | `restaurant@tomato.local` | `TomatoDemo!2026` |
| Rider | `rider@tomato.local` | `TomatoDemo!2026` |

```bash
TOKEN=$(curl -s http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"customer@tomato.local","password":"TomatoDemo!2026"}' | jq -r .token)
```

Demo riders are **not** auto-online; send a location ping first if you want the demo rider to receive offers. Eval riders are pre-positioned (see note above).

---

## API summary

Base path `/api`. Authenticated calls use `Authorization: Bearer <JWT>`. Errors always look like:

```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "The order cannot be accepted until payment has succeeded",
    "request_id": "9f0f2c1b-…"
  }
}
```

`X-Request-Id` is echoed on responses; a caller-supplied `X-Request-Id` (≤128 chars) is honoured.

### Auth
| Method & path | Description |
|---|---|
| `POST /api/auth/register` | Register a customer. Local/demo role registration is configurable; production defaults to customer-only. Returns JWT + user. |
| `POST /api/auth/login` | Email + password → JWT. |
| `GET /api/auth/me` | Current user. |

### Orders
| Method & path | Description |
|---|---|
| `POST /api/orders` | Customer creates an order. Requires `Idempotency-Key`. Body: `restaurant_id` (required), `items` and/or `total`, optional delivery fields. `total` is computed from items when omitted. |
| `GET /api/orders` | Role-scoped list (`?status=`, `?limit=`). |
| `GET /api/orders/:id` | Order JSON. |
| `POST /api/orders/:id/status` | State machine transition. |
| `GET /api/orders/:id/history` | Audit trail. |

**Idempotency:** the key is scoped to the authenticated customer. The first call returns `201`; identical retries return `200` with the original order and `Idempotency-Replayed: true`; reusing a key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`. A transaction-scoped advisory lock plus the unique index `(customer_id, idempotency_key)` make concurrent retries safe.

**Order JSON (abridged):**

```json
{
  "id": "…",
  "status": "PLACED",
  "total": 24.5,
  "currency": "USD",
  "payment_status": "pending",
  "customer_id": "…",
  "restaurant_id": "…",
  "items": [{ "name": "Margherita Pizza", "quantity": 1, "price": 12.5 }],
  "delivery_address": "18 Lakeview Road",
  "delivery": { "lat": 12.9736, "lng": 77.5986 },
  "assigned_rider_id": null,
  "rider": null,
  "restaurant": { "id": "…", "name": "Tomato Demo Kitchen", "lat": 12.9756, "lng": 77.5966 },
  "promised_at": "2026-12-22T16:45:00.000Z",
  "accepted_at": null,
  "ready_at": null,
  "picked_up_at": null,
  "delivered_at": null,
  "canceled_at": null
}
```

### State machine

```
PLACED ──(restaurant/admin, payment paid)──▶ ACCEPTED ──(restaurant/admin)──▶ READY
  │                                             │                              │
  └──────────── CANCELLED ◀─────────────────────┴──────────────────────────────┘
                                                                                 │ (assigned rider/admin)
                                                                                 ▼
                                                                            PICKED_UP
                                                                                 │ (assigned rider/admin)
                                                                                 ▼
                                                                            DELIVERED
```

| Transition | Allowed actor | Extra rule |
|---|---|---|
| `PLACED → ACCEPTED` | owning restaurant or admin | `payment_status` must be `paid`, else `409 PAYMENT_REQUIRED` |
| `ACCEPTED → READY` | owning restaurant or admin | Atomically enqueues `dispatch_order` |
| `READY → PICKED_UP` | assigned rider or admin | `409 NO_RIDER_ASSIGNED` if no rider yet |
| `PICKED_UP → DELIVERED` | assigned rider or admin | Frees rider capacity |
| `PLACED/ACCEPTED → CANCELLED` | owning customer, owning restaurant, admin | Pending offers withdrawn |
| `READY → CANCELLED` | owning restaurant or admin only | Customer gets `409 CANCELLATION_NOT_ALLOWED` |
| `PICKED_UP/DELIVERED → CANCELLED` | nobody | `409 ILLEGAL_TRANSITION` |

Repeating a cancellation returns `200` with the cancelled order. Any other illegal transition (including self-transitions) returns `409 ILLEGAL_TRANSITION` with `details: { from, to, allowed }`. Wrong actor → `403 FORBIDDEN`.

### Riders & dispatch
| Method & path | Description |
|---|---|
| `POST /api/riders/:id/location` | Upsert live location, append history, mark online, recompute ETA, broadcast SSE. |
| `GET /api/riders/:id` | Online status, capacity, active/pending counts, last location. |
| `GET /api/riders/:id/offers` | Pending unexpired offers with pickup/drop-off, distance, expiry, surge bonus. |
| `POST /api/riders/:id/offers/:offerId/accept` | Accept an offer. Returns order fields at top level plus `{ order, offer, idempotent }`. |
| `GET /api/riders/:id/route` | Batched route for active orders (bonus). |

### Tracking (SSE)

```
GET /api/orders/:id/track
Authorization: Bearer <JWT>        (or ?token=<JWT> for EventSource)
Accept: text/event-stream
```

The first message is always a snapshot. Every message is an unnamed SSE event (`data: {json}\n\n`), so browser `EventSource.onmessage` and raw stream readers both work:

```
data: {"type":"snapshot","order_id":"…","status":"READY","eta_seconds":420,"eta_minutes":7,"eta":420,"eta_at":"…","rider":null,…}

data: {"type":"rider.assigned","order_id":"…","status":"READY","assigned_rider_id":"…","rider":{"id":"…","name":"Eval Rider 1","lat":12.972,"lng":77.594,"online":true},"rider_location":{"lat":12.972,"lng":77.594,"updated_at":"…"},"eta_seconds":395,"eta_minutes":7,"eta":395,"eta_at":"…"}

data: {"type":"rider.location","order_id":"…","status":"READY","rider_location":{"lat":12.975,"lng":77.597,"updated_at":"…"},"rider_lat":12.975,"rider_lng":77.597,"eta_seconds":340,…}

data: {"type":"order.updated","order_id":"…","status":"PICKED_UP","eta_seconds":265,…}
```

Event types: `snapshot`, `rider.assigned`, `rider.location`, `order.updated`, `order.cancelled` (plus `: ping` comment heartbeats every 15 s). Channels are per order and authorized to the owning customer, owning restaurant, assigned rider, or admin. Sending `Accept: application/json` returns the current snapshot once.

**ETA model** (`src/modules/tracking/eta.js`): haversine distance × 1.3 road factor ÷ 6 m/s, plus pickup service (60 s) and hand-off (90 s); adds expected prep/dispatch wait before READY. Recomputed on every location ping and status change; `eta_seconds = 0` for delivered/cancelled.

### Payments

```
POST /api/payments/webhook
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
Content-Type: application/json

{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"…","amount":24.5}}
```

- HMAC is computed over the exact raw request bytes. Signature and timestamp are checked **before** trusting the body.
- Missing/malformed/forged signature → `401 WEBHOOK_SIGNATURE_INVALID`; timestamp outside ±300 s → `401 WEBHOOK_TIMESTAMP_EXPIRED`.
- Event ids live in `payment_events` (PK). Exact replay → `200` with `duplicate: true` and no reprocessing. Same event id + different payload → `409 WEBHOOK_EVENT_ID_REUSED`. New event id for an already-paid order → `200`, `already_paid: true`.
- Amount must match the order total, else `422 PAYMENT_AMOUNT_MISMATCH` (the ledger insert rolls back so a corrected event can be retried).
- A missing order → `404 ORDER_NOT_FOUND` (nothing persisted). A cancelled order → `409 ORDER_CANCELLED`.
- The webhook only marks the order **paid**. It never accepts the order; the restaurant (or admin) must call `ACCEPTED`.

Example signing helper:

```js
import crypto from 'node:crypto';
const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id, amount } });
const t = Math.floor(Date.now() / 1000);
const v1 = crypto.createHmac('sha256', 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
fetch(url + '/api/payments/webhook', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` },
  body: raw,
});
```

### Support agent & ops
| Method & path | Description |
|---|---|
| `POST /api/support/ask` | Body `{ "question": "Where is my order?", "order_id"?: "…" }`. Returns `{ answer, intent, order_id, grounded, generated_by, tool_calls, facts }`. |
| `GET /api/ops/delays` | Admin. Classifies active + last-24h orders; returns flagged orders with `primary_reason`, `reasons[]`, `is_late`, `minutes_late`, counts by reason. |
| `GET /api/ops/overview` | Admin. Orders by status, riders online, queue stats, worker stats, SSE subscribers, surge cells. |
| `GET /api/ops/surge` | Admin. Top demand/supply cells with multipliers. |

**How the support agent stays grounded**

1. Intent classification (`where_is_my_order`, `why_late`, `unknown`) and optional order-id extraction from text.
2. Resolution: explicit `order_id` (access-checked) or latest active order for the caller (`find_latest_order`).
3. Real data tools are invoked and recorded: `get_order_status`, `get_rider_location`, `classify_delay` (plus `list_my_orders` when resolving without an id). Each tool queries PostgreSQL live state.
4. The answer is rendered from tool output by a deterministic template. If `LLM_API_KEY` is set, an LLM may only rephrase the already-grounded draft using the same facts; any error falls back to the template. Without a key (the default), `generated_by` is `"rules"` and no external AI service is involved.
5. The response includes the full `tool_calls` trace and `facts` so the answer can be audited against the order.

**Delay reasons** (`src/modules/support/delayClassifier.js`): `PAYMENT_PENDING`, `RESTAURANT_NOT_ACCEPTED`, `RESTAURANT_PREPARATION_DELAY`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_RESPONDING`, `NO_ONLINE_RIDERS_NEARBY`, `OFFER_AWAITING_RESPONSE`, `RIDER_DELAYED_AT_PICKUP`, `RIDER_OFFLINE`, `DELIVERY_AT_RISK`, `DELIVERY_RUNNING_LATE`, `LATE_DELIVERY`, `DELAYED_OTHER`, `ORDER_CANCELLED`, `ON_TRACK`. Each comes with a human-readable detail built from timestamps, offer counts, rider pings, and the rider’s last known location.

---

## Walkthrough answers

### How do you prevent double assignment?

Three layers, with the database as the source of truth:

1. **One order = one assignment row.** `orders.assigned_rider_id` is a single column. Accepting an offer locks the order row (`SELECT … FOR UPDATE`) and runs `UPDATE orders SET assigned_rider_id = $rider WHERE id = $order AND status = 'READY' AND assigned_rider_id IS NULL`. Only one transaction can hold the order lock; the next one sees the assigned rider and fails. A partial unique index also allows at most one `ACCEPTED` offer per order.
2. **One pending offer per order.** A partial unique index (`dispatch_offers_one_pending_idx`) guarantees the dispatcher can never hold two live offers for the same order. Acceptance withdraws any other pending offers for that order in the same transaction.
3. **Consistent lock ordering.** Every path that changes an order locks in the same order: **order row → rider row → offer row**. Accept, cancel, timeout, and dispatcher handoff all follow it, so there are no deadlocks between them. The rider row lock serializes all accepts for one rider, making the capacity check + assignment atomic across different orders.

### What happens when a rider accepts after the timeout?

The offer’s deadline is checked with the **database clock** inside the order-locked transaction, not with a timer or the worker’s scheduling. If `expires_at <= now()`, the accept is rejected with `409 OFFER_EXPIRED`; the transaction marks that offer `EXPIRED`, immediately creates an offer for the next nearest eligible rider (or schedules a dispatch retry if nobody is free), commits that handoff, and then returns the error. If the timeout worker is racing the accept, both paths serialize on the same order row: whichever gets the lock first wins. If the accept wins before expiry, the order is assigned and the later timeout job is a no-op; if the timeout wins, the late accept is rejected. The same code path is exercised concurrently in `test/dispatch.test.js` (“dispatch race”).

### How do location writes scale?

Each ping is **one SQL statement** (a CTE): UPSERT the rider’s single live row keyed by `rider_id` + append one history row when enabled. There is no read-modify-write, no per-ping row growth in the hot table, and no separate “online” update. Nearest-rider lookup uses a GiST index on `ll_to_earth(lat, lng)` with `earth_box(...) <@ ...` plus exact `earth_distance` and a radius filter; candidate eligibility is checked in the same query (last seen window, capacity subquery, pending-offer exclusion), then the winning rider row is locked with `FOR UPDATE OF u SKIP LOCKED` so concurrent dispatches never create duplicate offers for the same rider.

At 2,000 online riders pinging every 5 seconds that is ~400 one-statement writes/s plus 2,000 history rows/s — routine for PostgreSQL. The live table stays tiny (one row per rider), so it and its GiST index remain in cache. History is append-only, BRIN-indexed by time, and can be partitioned/retention-pruned or moved to ClickHouse/BigQuery without touching the hot path. The README’s evolution path (PostGIS or Redis GEO) is a drop-in replacement for the location store if write volume grows by an order of magnitude.

---

## Tests

`npm test` runs Node’s built-in test runner (`--test-concurrency=1`) against `TEST_DATABASE_URL`. It wipes and re-migrates the test database per test file. Current suite: **25 tests, all passing** (unit + API + dispatch races + SSE + payments + support + rate limit).

| File | Focus |
|---|---|
| `test/unit.test.js` | JWT, scrypt, geo/geohash, state machine policy, ETA, delay classifier, intent routing, webhook parsing, config validation, batch route |
| `test/api.test.js` | Health/docs/OpenAPI/404 shape, auth/roles/validation, eval hook + env flag, idempotent creation + concurrent keys, state machine/cancellation, payment webhook forgery/stale/replay/concurrency |
| `test/dispatch.test.js` | Nearest-rider first offer, timeout handoff, atomic accept + idempotent retries, capacity limits, stale-vs-new offer accept race, parallel capacity race, cancel-vs-offer, offline riders, SSE events + ETA updates + auth + `?token=` |
| `test/support.test.js` | Grounded “where is my order?” and “why is it late?” answers, tool trace, access control, honest no-order/on-track answers, ops delay classification, surge/overview |
| `test/rate-limit.test.js` | 429 shape, headers, per-bucket isolation |

### Simulator (G2)

```bash
# against a running server whose PAYMENT_WEBHOOK_SECRET matches
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate

# evaluation-shaped run: 300 orders, 100 riders, spread over 2 minutes, different city cell
node scripts/simulate.js --orders 300 --riders 100 --duration 120 --near-lat 13.05 --near-lng 77.65

# show all options
node scripts/simulate.js --help
```

The simulator creates actors via `/api/eval/actors`, starts 100 riders that ping a moving location every 5 s, creates orders through the API, signs payment webhooks, moves each order through `ACCEPTED → READY`, polls each rider’s offers, accepts, then `PICKED_UP → DELIVERED`. It verifies via `GET /api/orders/:id` that every order ends `DELIVERED` and checks for double assignments and capacity violations from the API responses.

Measured locally (single Node process + local PostgreSQL 14, concurrent producer burst, 350 ms rider poll interval):

| Run | Orders | Riders | Capacity | Elapsed | Delivered | Double assignments | Capacity violations |
|---|---|---|---|---|---|---|---|
| G2 default burst | 200 | 100 | 2 | 3.61 s | 200/200 | 0 | 0 |
| Evaluation-shaped burst | 300 | 100 | 2 | 4.71 s | 300/300 | 0 | 0 |

(With `--duration 120` the producer paces launches over 120 s; the burst numbers above are the harder scheduling case because 300 orders become READY in under a second and wait for capacity to free up.)

---

## Deployment

The repository is a single Node service and includes a [`Dockerfile`](Dockerfile), [`docker-compose.yml`](docker-compose.yml) for local use, and a [`.env.example`](.env.example). Any container host with a managed PostgreSQL works (Render, Railway, Fly.io, ECS, etc.).

1. Provision PostgreSQL (14+; `cube` and `earthdistance` are standard contrib modules — the migration runs `CREATE EXTENSION IF NOT EXISTS` for both).
2. Deploy the container/image with at least:
   ```
   DATABASE_URL=…
   DATABASE_SSL=true            # if the provider requires TLS
   NODE_ENV=production
   JWT_SECRET=<random 32+ chars>
   PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
   ENABLE_EVAL_ACTORS=true
   SEED_ADMIN_EMAIL=… SEED_ADMIN_PASSWORD=… SEED_DEMO=true DEMO_PASSWORD=…
   ```
3. Expose port `3000` (the platform’s `PORT` is honoured). Health check path: `/api/health`.
4. Migrations run automatically on boot under a PostgreSQL advisory lock. The worker starts in the same process (`WORKER_ENABLED=true`).
5. Run **one instance** unless you replace the in-process `TrackingHub` with shared pub/sub. The queue and row locks are already safe across instances.

Live link: <!-- LIVE_URL -->_to be added after deployment_.

---

## AI usage log

This project was built with an AI coding agent (OpenCode, model DeepSeek V4.1 Flash) in a single assisted build session on 2026-12-22. Log of AI use and how its output was verified:

| Area | AI contribution | Human/automated verification |
|---|---|---|
| Architecture & schema | Drafted module layout, PostgreSQL schema, lock ordering, queue design, and trade-offs | Reviewed against the brief; migrations applied against PostgreSQL 14; constraints exercised by tests |
| Implementation | Wrote API modules, dispatch worker, SSE hub, ETA, webhook verification, support agent, docs, tests, simulator | `npm test` (25 tests), `npm run check`, manual smoke flow, simulator runs (200/100 and 300/100) |
| Tests & race coverage | Generated unit/integration test scaffolding and concurrent race cases | Executed locally against real PostgreSQL; failures found and fixed (payment FK ordering, test isolation, dispatcher duplicate-offer race under concurrent dispatch) |
| Docs & OpenAPI | Drafted README, ARCHITECTURE, OpenAPI 3.0 document and custom `/docs` UI | Endpoints checked against running server and OpenAPI path list asserted in tests |
| Runtime AI | Support agent uses deterministic tool calling; optional LLM layer only rephrases grounded drafts (`LLM_API_KEY`, disabled by default) | Tests assert answers match live order state; `generated_by` exposes whether an LLM was used; tool trace returned |

Public business-role registration is disabled in production by default (`ALLOW_PUBLIC_ROLE_REGISTRATION=false`). Enable it only behind a trusted provisioning flow.

No secrets or private credentials are committed; `.env` is git-ignored and only `.env.example` placeholders are committed. AI-generated code was not assumed correct: claims in this README are backed by the tests, measured runs, or linked source files.

---

## Repository layout

```
src/
  server.js                  process entry (listen + graceful shutdown)
  app.js                     Fastify app, hooks, error handling, wiring
  config.js                  env-driven configuration + production validation
  openapi.js / docs.js       OpenAPI 3.0 spec + /docs HTML renderer
  db/
    pool.js                  pg pool + transaction helper
    migrate.js               advisory-locked SQL migration runner
    seed.js                  idempotent admin/demo accounts
    migrations/001_init.sql  schema, constraints, indexes
  lib/
    auth.js, jwt.js, password.js, errors.js, validate.js, geo.js, rateLimit.js
  modules/
    auth/                    register / login / me
    eval/                    POST /api/eval/actors (flag-gated)
    orders/                  service, routes, state machine
    dispatch/                queue, worker, dispatch service, surge
    riders/                  location store, routes, batch route
    tracking/                ETA, SSE hub, tracking service/routes
    payments/                webhook verification + idempotent ledger
    support/                 agent, tools, delay classifier
    ops/                     delay dashboard, overview, surge routes
scripts/
  simulate.js                G2 simulator
  check.js                   syntax + OpenAPI check
test/                        unit + integration tests and helpers
Dockerfile, docker-compose.yml, .env.example, ARCHITECTURE.md
```

## Known limitations / next steps

- SSE fan-out and rate-limit buckets are in-process; multi-instance deployments should move them to Redis pub/sub and Redis counters.
- The optional LLM phrasing layer is not enabled on the public deployment (no external key); the deterministic tool-calling agent is the supported path and is what the tests exercise.
- Refunds after cancellation of a paid order are not implemented; the mock provider only emits `payment.succeeded`.
- Location history is kept for every ping by default; production would add retention/partitioning and possibly sample or stream history separately.
- Push notifications to riders (FCM/APNs) are replaced by polling `GET /api/riders/:id/offers`, which is what the test contract uses.
