# Tomato Backend — Architecture

This document explains how the system is put together, why it is safe under concurrent dispatch, and where the trade-offs are.

---

## 1. System context

Tomato is one deployable Node.js process backed by PostgreSQL. Inside that process, modules have clear responsibilities and communicate through explicit service calls and a durable queue; there are no hidden side effects inside HTTP handlers beyond writing to the database and enqueueing jobs.

```mermaid
flowchart TB
  subgraph Clients
    C[Customer]
    R[Restaurant]
    D[Rider device]
    P[Payment provider]
    A[Admin / Ops]
  end

  subgraph Deployable["Tomato deployable (Node.js / Fastify)"]
    API[HTTP API layer<br/>CORS, request ids, rate limit, error envelope]
    AUTH[Auth service<br/>JWT HS256, RBAC]
    ORD[Orders module<br/>state machine, idempotency, history]
    RID[Riders module<br/>location store, offers, batch route]
    PAY[Payments module<br/>HMAC verification, event ledger]
    TRK[Tracking module<br/>ETA, SSE routes, TrackingHub]
    SUP[Support module<br/>tool-calling agent, delay classifier]
    OPS[Ops module<br/>delay dashboard, overview, surge]
    Q[[JobQueue adapter]]
    W[DispatchWorker × N loops]
    DISP[Dispatch service<br/>nearest rider, offers, timeout handoff, accept]
  end

  PG[(PostgreSQL<br/>users, orders, offers,<br/>live locations, history,<br/>payment_events, queue_jobs)]
  LLM[(Optional LLM<br/>phrasing only)]

  C --> API
  R --> API
  D --> API
  P --> API
  A --> API
  API --> AUTH
  API --> ORD
  API --> RID
  API --> PAY
  API --> TRK
  API --> SUP
  API --> OPS
  ORD -->|enqueue in READY TX| Q
  PAY -->|paid flag| ORD
  RID --> TRK
  ORD --> TRK
  DISP --> TRK
  SUP -.optional rephrase.-> LLM
  Q --> W
  W --> DISP
  DISP -->|offer + timeout job in same TX| Q
  ORD --> PG
  RID --> PG
  PAY --> PG
  SUP --> PG
  OPS --> PG
  DISP --> PG
  Q --> PG
  TRK -->|SSE| C
```

### Module responsibilities

| Module | Responsibility | Never does |
|---|---|---|
| `auth` | Register/login, scrypt hashing, JWT issue/verify, role checks | Store sessions |
| `orders` | Order creation with idempotency, state machine transitions, history, READY enqueue | Match riders or create offers |
| `dispatch` | Durable queue, worker loops, nearest-candidate selection, offers, timeout handoff, accept transaction, surge | Run inside request threads or hold in-memory locks for correctness |
| `riders` | Location upsert/history, online computation, offers listing, batch route | Assign orders |
| `tracking` | ETA computation, snapshot building, in-process pub/sub, SSE streams | Persist events |
| `payments` | Raw-body signature check, replay ledger, amount validation, paid flag | Auto-accept orders |
| `support` | Intent extraction, order resolution, tool calls, grounded templating, optional LLM rephrasing, delay classification | Answer from anything except tool results |
| `ops` | Delay dashboard, live overview, surge cells | Mutate orders |

---

## 2. Data model

```mermaid
erDiagram
  USERS ||--o{ ORDERS : "customer places"
  USERS ||--o{ ORDERS : "restaurant receives"
  USERS ||--o{ ORDERS : "rider assigned"
  USERS ||--o{ DISPATCH_OFFERS : "receives"
  ORDERS ||--o{ DISPATCH_OFFERS : "offered via"
  ORDERS ||--o{ ORDER_STATUS_HISTORY : "audit"
  USERS ||--|| RIDER_LIVE_LOCATIONS : "latest ping"
  USERS ||--o{ RIDER_LOCATION_HISTORY : "pings"
  ORDERS ||--o{ PAYMENT_EVENTS : "paid by"

  USERS {
    uuid id PK
    text role "customer|restaurant|rider|admin"
    text email UK
    text password_hash
    int capacity "riders: 1..10"
    float lat "restaurants/customers"
    float lng
    int prep_time_minutes "restaurants"
  }
  ORDERS {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
    text payment_status "pending|paid|failed|refunded"
    numeric total
    jsonb items
    float delivery_lat
    float delivery_lng
    uuid assigned_rider_id FK "single source of truth"
    timestamptz promised_at
    timestamptz accepted_at/ready_at/picked_up_at/delivered_at/canceled_at
    text idempotency_key
    text request_hash
    numeric surge_multiplier
  }
  DISPATCH_OFFERS {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING|ACCEPTED|EXPIRED|CANCELLED|REJECTED"
    timestamptz offered_at
    timestamptz expires_at
    float distance_m
    numeric surge_multiplier
    numeric bonus
    int sequence
  }
  RIDER_LIVE_LOCATIONS {
    uuid rider_id PK
    float lat
    float lng
    text geohash
    float heading
    float speed_mps
    timestamptz last_seen_at
  }
  RIDER_LOCATION_HISTORY {
    bigserial id PK
    uuid rider_id FK
    float lat
    float lng
    timestamptz recorded_at
  }
  PAYMENT_EVENTS {
    text id PK "provider event id"
    text type
    uuid order_id FK
    numeric amount
    text payload_hash
    timestamptz processed_at
  }
  QUEUE_JOBS {
    bigserial id PK
    text kind "dispatch_order|offer_timeout"
    jsonb payload
    text dedupe_key
    int priority
    timestamptz run_at
    text status "pending|processing|done|failed"
    int attempts
  }
```

### Design choices in the schema

- **One identity table (`users`) for all actors.** A restaurant’s `users.id` is its `restaurant_id`; a rider’s `users.id` is its `rider_id` and JWT `sub`. This keeps authorization checks trivial and avoids extra joins in hot dispatch queries. Role-specific columns (`capacity`, `lat/lng`, `prep_time_minutes`) are nullable / defaulted according to role.
- **No status enum type, just CHECK constraints.** Migrations stay simple; API validation owns user-facing status errors.
- **`orders.assigned_rider_id` is the only assignment truth.** Dispatch offers are an audit/negotiation log, not the assignment record.
- **Partial unique indexes enforce invariants in the database, not only in code:**
  - `orders_customer_idempotency_idx (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL`
  - `dispatch_offers_one_pending_idx (order_id) WHERE status = 'PENDING'` — at most one live offer per order
  - `dispatch_offers_one_accepted_idx (order_id) WHERE status = 'ACCEPTED'` — at most one winning offer per order
  - `queue_jobs_pending_dedupe_idx (dedupe_key) WHERE status = 'pending' AND dedupe_key IS NOT NULL` — one pending job per dispatch/timeout key
- **Geospatial indexes:** `rider_live_locations` has a GiST index on `ll_to_earth(lat, lng)` (from `cube` + `earthdistance`), plus `(last_seen_at)` and `(geohash)` indexes. `rider_location_history` has a BRIN index on `recorded_at`.
- **Numeric money** uses `numeric(12,2)` and is converted to JS numbers at the API boundary.

---

## 3. Order lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer
  participant API as API
  participant DB as PostgreSQL
  participant WH as Payment webhook
  participant R as Restaurant
  participant Q as queue_jobs
  participant W as DispatchWorker
  participant D as Rider
  participant H as TrackingHub/SSE

  C->>API: POST /api/orders (Idempotency-Key, body)
  API->>DB: advisory lock(customer:key) → existing? → INSERT order + history
  API-->>C: 201 order (PLACED, payment pending)
  C->>WH: provider payment.succeeded (signed)
  WH->>DB: verify HMAC/timestamp → insert payment_events → lock order → amount check → paid
  WH-->>C: 200 received
  R->>API: POST /orders/:id/status ACCEPTED
  API->>DB: lock order → payment paid? → ACCEPTED + history
  R->>API: POST /orders/:id/status READY
  API->>DB: lock order → READY + history + enqueue dispatch_order (same TX)
  API-->>R: 200 READY (no dispatch work here)
  API->>Q: NOTIFY/wake worker
  W->>Q: claim due job FOR UPDATE SKIP LOCKED
  W->>DB: lock order → surge → nearest candidate (locks rider SKIP LOCKED) → INSERT offer + offer_timeout job
  D->>API: GET /api/riders/:id/offers
  D->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>DB: lock order → lock rider → lock offer → now < expires? → capacity? → assign
  API->>H: publish rider.assigned snapshot
  D->>API: POST /orders/:id/status PICKED_UP
  API->>H: publish order.updated (recomputed ETA)
  D->>API: POST /orders/:id/status DELIVERED
  API->>H: publish order.updated (ETA 0, capacity released)
```

### READY transition details

1. `SELECT * FROM orders WHERE id = $1 FOR UPDATE`.
2. Run pure policy `authorizeTransition(order, 'READY', actor)` — only the owning restaurant or an admin.
3. `UPDATE orders SET status='READY', ready_at=now()`.
4. Compute the local surge multiplier (two small indexed counts within 4 km).
5. Insert a `dispatch_order` job with `dedupe_key = 'dispatch:<orderId>'`, `priority = round(surge × 100)`, `run_at = now()`.
6. Insert `order_status_history`; commit.
7. Wake the local worker (plus polling fallback). Publish an SSE snapshot.

If step 5 rolls back, no job exists; if the process crashes after commit before waking the worker, polling picks the job up within `WORKER_POLL_MS` (500 ms default; local enqueue wakes loops immediately).

### Cancellation

`authorizeTransition` encodes the cancellation matrix. Cancelling locks the order row, sets `status = 'CANCELLED'`, and updates all `PENDING` offers for that order to `CANCELLED` in the same transaction. A late accept then fails either on the offer status (`OFFER_EXPIRED`) or the order status (`ORDER_NOT_AVAILABLE`). Cancellation is idempotent (`200` again).

---

## 4. Dispatch under concurrency

### 4.1 Durable queue

`queue_jobs` is a PostgreSQL table used as a transactional outbox/work queue:

- **Enqueue inside caller transaction** (`INSERT … ON CONFLICT (dedupe_key) … DO NOTHING`). State change and job commit atomically.
- **Claim** with:
  ```sql
  WITH next_job AS (
    SELECT id FROM queue_jobs
    WHERE status = 'pending' AND run_at <= now()
    ORDER BY priority DESC, run_at ASC, id ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  UPDATE queue_jobs q SET status='processing', locked_at=now(), attempts=attempts+1, …
  FROM next_job WHERE q.id = next_job.id RETURNING q.*;
  ```
  Multiple worker loops (default 4) and multiple app instances can claim safely.
- **Lease recovery:** jobs stuck in `processing` longer than `WORKER_LEASE_SECONDS` are returned to `pending` at startup.
- **Failure:** retry with exponential backoff (`250ms × 2^(attempts-1)`, capped at 30s) until `WORKER_MAX_ATTEMPTS`; last error stored for ops.
- **Retry without burning attempts:** handlers can return `{ retryAfterMs }` (used when no rider is free). The worker reschedules the same job and resets attempts, so a waiting order keeps polling for a rider indefinitely without eventually failing.
- **Deduplication:** `dispatch:<orderId>` prevents piling up dispatch jobs for one order; `offer_timeout:<offerId>` gives every offer exactly one timeout job.

Jobs:

| Kind | Payload | Created by | Handler behavior |
|---|---|---|---|
| `dispatch_order` | `{ order_id, surge_multiplier }` | READY transition, timeout handoff when nobody is free, capacity rejection handoff | Lock order; if READY + unassigned, create nearest-rider offer + timeout job; if none eligible, return `{ retryAfterMs: DISPATCH_RETRY_MS }` |
| `offer_timeout` | `{ offer_id, order_id }` | Offer creation (same TX), run at `expires_at` | Lock order → offer; if still PENDING and due, mark EXPIRED and hand off to next nearest rider (or schedule dispatch retry) |

### 4.2 Choosing the nearest rider

```sql
SELECT rl.rider_id, rl.lat, rl.lng, rl.last_seen_at, u.capacity,
       earth_distance(ll_to_earth($1,$2), ll_to_earth(rl.lat, rl.lng)) AS distance_m
FROM rider_live_locations rl
JOIN users u ON u.id = rl.rider_id AND u.role = 'rider' AND u.is_active
WHERE rl.last_seen_at > now() - ($5 * interval '1 second')          -- online window (60s)
  AND ll_to_earth(rl.lat, rl.lng) <@ earth_box(ll_to_earth($1,$2), $3) -- GiST-indexed prefilter
  AND earth_distance(ll_to_earth($1,$2), ll_to_earth(rl.lat, rl.lng)) <= $3 -- exact radius
  AND (SELECT count(*) FROM orders active
       WHERE active.assigned_rider_id = rl.rider_id
         AND active.status IN ('ACCEPTED','READY','PICKED_UP')) < u.capacity
  AND NOT EXISTS (SELECT 1 FROM dispatch_offers pending
                  WHERE pending.rider_id = rl.rider_id
                    AND pending.status = 'PENDING' AND pending.expires_at > now())
  AND NOT EXISTS (SELECT 1 FROM dispatch_offers prior
                  WHERE prior.order_id = $4 AND prior.rider_id = rl.rider_id
                    AND prior.offered_at > now() - ($6 * interval '1 second'))
ORDER BY distance_m ASC, rl.rider_id ASC
LIMIT 1
FOR UPDATE OF u SKIP LOCKED
```

Why each clause exists:

- **Online window** (`last_seen_at > now() - RIDER_OFFLINE_SECONDS`): offline riders are invisible without needing a background “mark offline” job. Eval riders start with a ping timestamp; all riders expire 60s after their last ping.
- **GiST earth box + exact distance:** `earth_box` is indexable; `earth_distance` removes false positives from the bounding box. Ties broken by `rider_id` for deterministic tests.
- **Active count < capacity:** a rider carrying `capacity` orders is not eligible.
- **No pending offer:** a rider can only have one live negotiation at a time. This keeps the offer flow simple and prevents a rider from accumulating offers they cannot accept. Once they accept and still have spare capacity, they become eligible again for the next READY order.
- **No recent prior offer for this order:** after a timeout, the next offer goes to the next-nearest rider. The cooldown (120s) stops immediately re-offering to the same non-responding rider; once it lapses and everyone has been tried, the cycle can start again.
- **`FOR UPDATE OF u SKIP LOCKED`:** two dispatches for different orders that run concurrently cannot both choose the same rider. One locks the rider row while inserting the offer; the other skips that locked rider and takes the next candidate. This eliminated the benign-but-noisy `RIDER_AT_CAPACITY` races observed in early simulator runs. The lock ordering remains order → rider, the same as accept, so deadlocks cannot form.

### 4.3 Accept transaction and lock ordering

`acceptOffer(offerId, rider)`:

1. Cheap pre-check (no locks): fetch offer’s `order_id`, `rider_id`; reject unknown offer (`404`) or wrong rider (`403`).
2. `BEGIN`.
3. **Lock #1 — order:** `SELECT * FROM orders WHERE id = $order FOR UPDATE`.
4. **Lock #2 — rider:** `SELECT id, role, capacity FROM users WHERE id = $rider FOR UPDATE`.
5. **Lock #3 — offer:** `SELECT * FROM dispatch_offers WHERE id = $offer FOR UPDATE`.
6. Idempotent replay: if offer is already `ACCEPTED` by this rider and the order is assigned to them → return success.
7. If offer not `PENDING` → `409 OFFER_EXPIRED`.
8. If order not `READY` or already assigned → `409 ORDER_NOT_AVAILABLE`.
9. Read the **database clock** (`SELECT now()`). If `expires_at <= now()` → mark offer `EXPIRED`, hand off to next rider in this same transaction, commit, then return `409 OFFER_EXPIRED`.
10. Count active assignments for rider. If `active + 1 > capacity` → mark offer `REJECTED`, hand off to next rider in this same transaction, commit, then return `409 RIDER_AT_CAPACITY`.
11. `UPDATE orders SET assigned_rider_id = $rider, assigned_at = now() WHERE id = $order AND status = 'READY' AND assigned_rider_id IS NULL RETURNING *`. If 0 rows (defensive) → `409 ORDER_ALREADY_ASSIGNED`.
12. Mark offer `ACCEPTED`; cancel any other pending offers for the order (defensive); commit.
13. After commit: publish `rider.assigned` snapshot and wake the worker.

**Why this cannot double-assign or exceed capacity:**

- **Same order, two riders:** both transactions must lock the same order row first. The winner assigns and commits; the loser then reads the committed row (READ COMMITTED takes a fresh snapshot per statement) and fails step 7/8/11. Additionally, `dispatch_offers_one_accepted_idx` and the single `orders.assigned_rider_id` column make two accepted offers or two riders physically unrepresentable.
- **Same rider, two orders:** both transactions lock the same rider row (step 4) in addition to their own order row. They serialize at the rider lock. The first counts `active = 0` and may assign up to capacity; the second counts committed assignments fresh and rejects if capacity is full. The order locks are distinct, so there is no cycle (a transaction never waits on a second rider).
- **Late accept vs timeout worker:** both acquire the order row lock first. If accept gets it first and the DB clock is before `expires_at`, it assigns; the timeout job (if already claimed) then sees the order assigned / offer accepted and does nothing. If timeout gets it first (or the clock is already past expiry), the offer is expired and the accept sees `EXPIRED`, commits the handoff, and returns `409`.
- **Cancel vs accept:** cancel also locks the order row first; whichever wins, the other sees a terminal state or withdrawn offer.
- **Deadlock freedom:** all multi-row lockers acquire in the same total order: `orders` → `users(rider)` → `dispatch_offers`. Dispatcher candidates lock `orders` → `users(rider)` only. Location pings don’t take order/rider locks. Timeout and dispatch handoff lock `orders` → `users(rider)` → insert offer. There is no path that takes the rider lock before an order lock.

### 4.4 Timeout handoff

The timeout job runs at `offers.expires_at`. If the worker fires a few milliseconds early, it computes the difference against the DB clock and returns `{ retryAfterMs }` so it runs again at the true deadline. Otherwise it marks the offer `EXPIRED` and calls `handOffToNextRiderTx` while holding the order lock: compute surge, run candidate query (prior-offer exclusion now includes the just-expired rider), insert new offer, enqueue its timeout job, update order surge. If no candidate exists, it enqueues `dispatch_order` at `now() + DISPATCH_RETRY_MS`.

The same handoff helper is used when an accept loses to expiry or hits capacity, so an order never sits idle waiting for a retry when another rider is available right now.

### 4.5 Why `offer_timeout` jobs are reliable

- Created in the same transaction as the offer.
- Unique dedupe key per offer, so there is never more than one.
- Runs with `run_at = expires_at`, and expiry is **also** enforced inside accept using the DB clock, so a delayed worker can never let an expired offer be accepted.
- An accepted/cancelled offer’s timeout job is a harmless no-op when it later runs.

---

## 5. Rider location store

### Write path

One SQL statement per ping (a CTE):

```sql
WITH upsert AS (
  INSERT INTO rider_live_locations (rider_id, lat, lng, geohash, accuracy_m, heading, speed_mps, last_seen_at, updated_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now())
  ON CONFLICT (rider_id) DO UPDATE SET
    lat=EXCLUDED.lat, lng=EXCLUDED.lng, geohash=EXCLUDED.geohash,
    accuracy_m=EXCLUDED.accuracy_m, heading=EXCLUDED.heading, speed_mps=EXCLUDED.speed_mps,
    last_seen_at=now(), updated_at=now()
  RETURNING rider_id, lat, lng, geohash, accuracy_m, heading, speed_mps, last_seen_at
), history AS (
  INSERT INTO rider_location_history (rider_id, lat, lng, accuracy_m, recorded_at)
  SELECT rider_id, lat, lng, accuracy_m, last_seen_at FROM upsert WHERE $8::boolean
)
SELECT * FROM upsert;
```

- The live table has exactly one row per rider. The update is a primary-key lookup and HOT update; no row count growth.
- History is an append in the same round trip, optional via `LOCATION_HISTORY_ENABLED`.
- After the write, the handler queries the rider’s active assigned orders (at most `capacity`, typically 2) and publishes a fresh snapshot to the SSE hub. That’s one indexed query on `orders_assigned_active_idx` plus at most two snapshot reads per ping.

### Read path (nearest riders)

Described in §4.2. Complexity is dominated by the GiST index scan over a bounding box around the restaurant, typically tens of candidates in a city; the planner can also use `rider_live_seen_idx` to restrict to recently seen riders.

### Offline detection

Derived, not stored: `online = last_seen_at > now() - RIDER_OFFLINE_SECONDS`. Every place that cares (offer eligibility, rider status, ETA `rider.online`, support tools, delay classifier, ops overview, surge supply) uses the same rule. No sweeper is required, so there is no window where an offline rider is still eligible or an online rider is wrongly marked offline. When a rider later pings, they are online again immediately.

### Scaling estimate

| Riders online | Ping interval | Writes/s (live + history) | Live table size | History/day |
|---:|---:|---:|---:|---:|
| 500 | 5 s | 200 | 500 rows | 8.6 M rows |
| 2,000 | 5 s | 800 | 2,000 rows | 34.6 M rows |
| 10,000 | 5 s | 4,000 | 10,000 rows | 172.8 M rows |

Tomato’s 50,000 orders/day in one city is roughly 35 orders/minute at peak-hour averages, with bursts; the rider fleet needed is hundreds, not tens of thousands. The live table stays entirely in memory. At 10k riders, history would be partitioned by day or moved to a stream/analytics store, and Redis GEO (or PostGIS) could replace the live table behind the same `locationStore` interface.

### Why `earthdistance` instead of PostGIS / Redis GEO?

- **PostgreSQL-native:** works on any standard managed Postgres; no second datastore or extension whitelist beyond contrib modules.
- **Transactional with offers/orders:** the candidate query, capacity subquery, pending-offer exclusion, and rider row lock all run in one SQL statement in the same database as the assignment transaction. With Redis GEO, the nearest-rider read and the Postgres assignment would live in separate systems and require reconciliation.
- **Good enough at this scale:** for a few thousand riders and at most a few dozen READY orders in a city, a GiST earth-box query is sub-millisecond to low-millisecond. PostGIS `geography` would be the next step if geospatial features (polygons, routing, distance matrices) are needed; Redis GEO if pings grow by 10× and Postgres write pressure dominates.

---

## 6. Real-time tracking and ETA

- `TrackingHub` is an in-process map `orderId → Set<listener>`. `publishSnapshot(orderId, type)` loads the joined order/restaurant/rider/live-location row, builds a snapshot, and calls listeners synchronously.
- SSE handler flow:
  1. Authenticate (header or `?token=`), authorize order visibility.
  2. `reply.hijack()` and write SSE headers (`text/event-stream`, `no-cache`, `X-Accel-Buffering: no`).
  3. Subscribe to the order channel **before** reading the snapshot. Events arriving during the snapshot read are buffered and flushed right after the snapshot, so no update is missed and no stale update overwrites a newer snapshot.
  4. Keep the connection open; send `: ping` comments every 15s; clean up on socket close/error.
- Publishing sources:
  - READY/ACCEPTED/cancel/pickup/delivery transitions → `order.updated` / `order.cancelled` (from the order service after commit).
  - Accept → `rider.assigned`.
  - Every location ping → `rider.location` for each active order assigned to that rider, with a recomputed ETA.
  - Payment success also publishes `order.updated` (payment status change).
- A fast customer reading events will see ETA change as the rider moves; a `PICKED_UP` transition removes the pickup leg and service time; `DELIVERED` sets ETA to 0.

### ETA model

All constants are in `src/modules/tracking/eta.js`:

| Segment | Estimate |
|---|---|
| Travel | `haversine(from,to) × 1.3 / 6.0 m/s` |
| READY, assigned rider | travel(rider → restaurant) + travel(restaurant → drop-off) + 60s pickup + 90s hand-off |
| READY, no rider | 120s dispatch wait + travel(restaurant → drop-off) + 90s hand-off |
| ACCEPTED | remaining prep time + dispatch wait + travel + hand-off |
| PLACED | full prep time + dispatch wait + travel + hand-off |
| PICKED_UP | travel(rider → drop-off) + 90s hand-off |
| DELIVERED / CANCELLED | 0 |

The results are rounded to 5-second increments (minimum 5s for active orders) to avoid noisy jitter, and `eta_at` is an absolute ISO timestamp so clients can tick locally between pings.

---

## 7. Payments

```mermaid
sequenceDiagram
  autonumber
  participant P as Provider
  participant API as Webhook handler
  participant DB as PostgreSQL
  P->>API: POST /api/payments/webhook (raw JSON + X-Signature)
  API->>API: parse t/v1 → timestamp window ±300s → HMAC-SHA256(secret, "t.rawBody") timing-safe compare
  alt bad signature / stale
    API-->>P: 401 WEBHOOK_SIGNATURE_INVALID / WEBHOOK_TIMESTAMP_EXPIRED
  else verified
    API->>API: validate event shape
    API->>DB: BEGIN; order exists?; INSERT payment_events ON CONFLICT DO NOTHING
    alt duplicate event id
      API->>DB: SELECT existing; compare payload hash/order/amount
      API-->>P: 200 duplicate:true (or 409 if payload differs)
    else new event
      API->>DB: SELECT order FOR UPDATE; amount == total?; not CANCELLED?
      API->>DB: payment_status='paid', payment_id, paid_at, payment_amount
      API->>DB: COMMIT
      API->>API: publish order.updated SSE
      API-->>P: 200 received:true, duplicate:false
    end
  end
```

- Signature verification uses the exact bytes captured by Fastify’s custom JSON content-type parser (`request.rawBody`), not a re-serialized body.
- `timingSafeEqual` avoids leaking signature bytes through timing.
- Replay protection has two layers: the timestamp window (±300s) and the `payment_events` primary key. Exact replays are acknowledged idempotently with `duplicate: true` and do not touch the order; reusing an event id with a different payload is a `409`.
- Any failure after the ledger insert rolls the transaction back, including the insert; an unknown order or wrong amount can therefore be retried with a corrected event without poisoning the event id.
- The order is never auto-accepted by payment. The state machine still requires the restaurant to accept.

---

## 8. Grounded support agent

The support agent is an orchestration layer, not a free-form chatbot:

```
question ──▶ classifyIntent ──▶ resolve order (explicit id or find_latest_order)
                                      │
                                      ├─▶ get_order_status(order_id)      [real SQL]
                                      ├─▶ get_rider_location(order_id)    [real SQL + ETA]
                                      ├─▶ classify_delay(order_id)        [real SQL + timestamps]
                                      └─▶ list_my_orders                  [resolution context]
                                      │
                                      ▼
                         deterministic answer template from tool results
                                      │
                          (optional) LLM rephrases draft using same facts
                                      │
                                      ▼
           { answer, intent, order_id, grounded:true, generated_by, tool_calls, facts }
```

- **Access control happens in the tools:** an explicit `order_id` is loaded and checked against the caller (`customer` owns it, `restaurant` owns it, `rider` is assigned, or admin). A customer cannot use the agent to read another customer’s order (`403`).
- **No order:** `find_latest_order` returns null and the answer says it could not find any orders; it does not fabricate a status.
- **“Why is it late?” when not late:** the classifier reports `is_late: false` and the answer says the order is not past its promised time yet, while optionally mentioning a real risk factor (e.g. offer awaiting response).
- **Delay classification:** deterministic rules compare `now()` and terminal timestamps with real order timestamps, offer counts, online-rider counts near the restaurant, rider last-ping time, prep-time expectations, and ETA vs promised time. The same classifier powers `GET /api/ops/delays`, so support answers and ops dashboards cannot disagree.
- **Optional LLM layer:** if `LLM_API_KEY` is configured, the LLM receives the question, the deterministic draft, and a compact facts object, and is instructed to rewrite without adding or changing facts. It is never used to classify intent, resolve orders, or fetch data. If the call fails or times out, the deterministic draft is returned. The response labels which path was used.

---

## 9. Bonus features

### Batching (capacity + route)

- Capacity is a first-class field on riders (`rider_capacity`, 1–5). A rider may hold up to `capacity` active orders (`READY` assigned + `PICKED_UP`). Capacity is counted across different orders and enforced under the rider row lock, so the batching mechanism cannot be used to exceed capacity.
- The dispatcher offers a second order to a rider who is already carrying one as long as `active < capacity` and they have no pending offer. The rider can accept it alongside the first.
- `GET /api/riders/:id/route` produces a greedy nearest-neighbour batched route: pick up all READY orders first (nearest pickup from the rider’s live position), then drop off all active orders in nearest-neighbour order from the last pickup. For two READY orders this is a 4-stop route `pickup → pickup → dropoff → dropoff`.
- The route is deterministic and cheap (at most `capacity` orders), so it runs in the request without affecting dispatch correctness.

### Surge-aware assignment

- `computeSurge(lat, lng)` counts within 4 km:
  - **demand:** `READY` orders with no rider assigned;
  - **supply:** online riders with spare capacity and no pending offer.
- `multiplier = clamp(1 + 0.25 × (demand / max(supply, 1) − 1), 1, 3)` when demand > supply, otherwise 1.
- Surge affects dispatch in two ways:
  1. The `dispatch_order` job priority is `round(multiplier × 100)`, and the worker claims `ORDER BY priority DESC, run_at ASC`. Busy cells get dispatched first.
  2. Offers carry `surge_multiplier` and `bonus = base_fee × (multiplier − 1)` so riders see the incentive in `GET /offers`.
- `GET /api/ops/surge` and `GET /api/ops/overview` surface current hot cells for demo/ops.

### Rate limiting

- In-process fixed-window limiter hooked as `onRequest`, ahead of auth and handlers.
- Buckets: `auth` and `eval` per client IP; `webhook` per IP; `location`, `offers`, `orders:create`, `orders:status`, `support:ask`, and general API per bearer-token digest (or IP when unauthenticated).
- Generous defaults protect the service without throttling the evaluation simulator (e.g. 240 location pings/min per rider token = 20× the required 12/min; 3000 offer polls/min per rider token; 6000 webhooks/min per IP).
- On rejection: `429` with the standard error envelope, `details.retry_after_seconds`, `Retry-After`, and `X-RateLimit-*` headers.

---

## 10. Trade-offs

| Decision | Benefit | Cost / when to change |
|---|---|---|
| **PostgreSQL as queue** (`queue_jobs`, SKIP LOCKED) | Transactional enqueue with state change; no extra broker; easy local/CI; durable | Polling latency (mitigated by immediate local wake + 500ms fallback poll); high job throughput eventually needs Redis/Streams/Kafka or tuned batching. For 50k orders/day it is far below limits. |
| **Single deployable, worker in process** | One thing to deploy/monitor; worker and API share code/config | Worker and API scale together; SSE hub and rate limiter are per instance. Queue and row locks are already multi-instance-safe. To scale: set `WORKER_ENABLED=false` on API instances and run worker-only instances, and move hub/limits to Redis. |
| **`cube` + `earthdistance` over PostGIS** | Standard contrib, no PostGIS install; everything in one SQL statement with transactional locks | Fewer geospatial features; bounding box + exact distance only. Move to PostGIS `geography` for polygons/routing. |
| **Live location as one upserted row per rider** | Tiny hot table, PK upsert, no stale-row cleanup; always exact latest point | History is a second write; high ping volumes need retention/partitioning. Redis GEO is the alternative if Postgres writes dominate. |
| **Offline derived from `last_seen_at`** | No background job; no wrong-state window; works across instances | Every query must carry the time predicate (wrapped in shared repositories/helpers). |
| **Sequential single offer (one pending per order)** | Simple fair timeout semantics; DB-enforced uniqueness; easy to reason about | A rider cannot see competing offers; acceptance has no “first to accept wins” race between riders. That matches the brief (“offer to nearest; 30s; move to next”). |
| **Deterministic support agent, optional LLM** | Zero hallucination risk; works with no API key; testable; full tool trace | Less fluent than a fully generative agent. LLM phrasing can be enabled without changing grounding. |
| **In-process SSE hub** | Zero infrastructure; synchronous fan-out; low latency | Single-instance only. Replace `TrackingHub.publish/subscribe` with Postgres LISTEN/NOTIFY or Redis pub/sub for multi-instance. |
| **Stateless JWT** | No session store; simple horizontal scaling | Revocation is only via expiry (24h default); deactivated users with unexpired tokens still pass role checks unless a DB lookup is added. Add short TTLs + refresh tokens for production. |
| **In-memory rate limiter** | No extra dependency; works in one deployable | Limits are per instance; move to Redis for a fleet. |
| **Idempotency via advisory lock + unique index** | Handles concurrent retries; returns original order | Stores request hash only; keys expire only when orders are archived. Fine at this scale. |

---

## 11. Failure modes

| Failure | Effect | Recovery |
|---|---|---|
| API process crashes after READY commit | Dispatch job is already committed; SSE clients disconnect | On restart, worker polling picks up pending job; SSE clients reconnect and get a fresh snapshot. |
| Worker crashes mid-job | Job stays `processing` | After `WORKER_LEASE_SECONDS`, startup recovery resets it to `pending`; handlers are idempotent (`dispatch_order` checks for an existing pending offer/assignment; timeout checks offer status). |
| Rider accepts as timeout fires | Serialized on order row | One wins: accepted before expiry, or expired + handoff then `409 OFFER_EXPIRED` to the late rider. |
| Rider goes offline while carrying orders | ETA shows `rider.online:false`; classifier flags `RIDER_OFFLINE`; support mentions stale location | Rider’s next ping brings them online; ops can reassign manually in a future extension. |
| Duplicate webhook delivery | Ledger PK + `ON CONFLICT` | Exact duplicate returns `200 duplicate:true`; one order update. |
| Payment provider sends wrong amount | `422 PAYMENT_AMOUNT_MISMATCH`; transaction rolls back | Provider retries with correct amount/event id. |
| Evaluation client polls offers rapidly | Rate limiter may return 429 with `Retry-After` | Limits are generous by default; configure via env. |
| No riders online / all at capacity | Dispatch job reschedules every `DISPATCH_RETRY_MS` (1s), job attempts reset | Offer is created as soon as a rider pings or capacity frees, and the waiting order is the next dispatch. |

---

## 12. Scaling path toward (and beyond) 50k orders/day

The current architecture already exceeds the brief’s evaluation shape (300 orders / 100 riders in 2 minutes) by a wide margin; local burst tests complete 300 orders in under 5 seconds. For 50,000 orders/day in a city with peak bursts:

1. **API and worker split:** run API pods with `WORKER_ENABLED=false`, and worker pods with a worker-only entrypoint (or same image with `WORKER_ENABLED=true` and no traffic). Queue claims use `SKIP LOCKED`, and all invariants are database-enforced, so multiple worker instances are safe.
2. **SSE fan-out:** replace the in-process hub with Redis pub/sub or Postgres `LISTEN/NOTIFY`; each API pod subscribes and forwards to its local SSE clients.
3. **Rate limiting:** move fixed-window buckets to Redis (or API gateway) for fleet-wide limits.
4. **Location writes/history:** keep the live table in Postgres or move it to Redis GEO behind `locationStore`; partition `rider_location_history` by day and apply retention, or stream pings to an analytics store.
5. **Postgres capacity:** tune connection pool per pod, add read replicas for ops/support/list endpoints, and consider partitioning `orders` by month when the history grows.
6. **Dispatch tuning:** `WORKER_CONCURRENCY`, `DISPATCH_RADIUS_M`, `DISPATCH_RETRY_MS` are env-tunable. For cities with many waiting orders, replace the 1s fixed retry with exponential backoff or event-driven dispatch wake on rider location/delivery.
7. **Reliability:** add structured logs/metrics/traces (Fastify/Pino already emits JSON request logs), alerts on queue age and dispatch latency, and a dead-letter review for failed jobs.

---

## 13. Security notes

- Passwords are hashed with scrypt (N=16384, r=8, p=1, 16-byte salt, 64-byte key) and compared in constant time; password hashes are never returned.
- JWTs are HS256 with explicit issuer and expiry; production refuses to boot without a strong `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET`.
- Webhook HMAC is verified over raw bytes with constant-time comparison and a ±300s timestamp window.
- All resource endpoints authorize ownership/role, including SSE and support tools; order reads by unrelated users return `403`.
- SQL uses parameterized queries; dynamic `ORDER BY`/columns are never built from user input.
- CORS is permissive (`*`) for the evaluation API; tighten origins for a production frontend. Security headers (`nosniff`, `no-referrer`) are set globally.
- Eval actor creation is gated by `ENABLE_EVAL_ACTORS`; disable it (or protect it behind admin auth/network policy) outside evaluation. Demo accounts are only seeded when explicit env vars are set.
- Logs never include request bodies, tokens, passwords, or webhook payloads; errors return a generic `500 INTERNAL_ERROR` with a request id while details go to server logs.
