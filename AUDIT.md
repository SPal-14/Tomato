# Tomato Live codebase audit

## Scope

Static review of the API modules, PostgreSQL schema, queue and dispatch worker,
tracking gateway, payment webhook, support tools, API documentation, simulator,
and deployment configuration. Tests and the simulator were not run during this
audit.

## Requirement coverage

| Requirement | Result | Notes |
|---|---|---|
| M1 Auth and roles | Covered; hardened | JWT role checks, validation, password hashing, and a shared error envelope are present. Production customer registration is open; public rider/restaurant self-registration is disabled by default. Admin provisioning remains environment/seed based. |
| M2 Order state machine | Covered | Legal transitions and actor checks use an order row lock. Creation uses a customer/key unique index, advisory lock, and request hash. Acceptance requires paid status. |
| M3 Rider locations | Covered with retention caveat | The hot path upserts one rider row and has a GiST earth-distance index. Online state is derived from the last ping. Optional history is append-only and can grow without bound; the Render template disables it unless a retention policy is added. |
| M4 Dispatch concurrency | Covered | READY changes enqueue a durable PostgreSQL job in the state-change transaction. The worker claims with `SKIP LOCKED`; candidate riders are locked; accepts serialize on order then rider rows and recheck capacity and offer expiry. With no candidate, jobs retry on a short interval, which can increase DB work during sustained shortages. |
| M5 Tracking and ETA | Covered for one instance | SSE starts with a snapshot and sends location/status updates. The in-process hub does not broadcast between API replicas; keep one web instance or add Redis/Postgres pub-sub before horizontal scaling. |
| M6 Payments | Covered | HMAC checks the raw body, timestamp, and event ID; amount must match. Refunds and a provider simulator endpoint are not implemented. |
| M7 Grounded support | Covered; hardened | Tool calls read authorized live order data and deterministic templates answer questions. Optional LLM rewriting now falls back to the grounded draft if it introduces a new order status or UUID. |
| G1 Dispatch race tests | Present | Integration test files include dispatch race coverage. They were not run in this audit. |
| G2 Simulator | Present | `scripts/simulate.js` drives orders and riders through the API. It was not run in this audit. |
| Bonus | Present | Rider batching/route output, surge-aware dispatch, and rate limiting are implemented. The rate limiter is process-local and is not fleet-wide. |

## Changes made

- Added `ALLOW_PUBLIC_ROLE_REGISTRATION`; its production default is false, so public registration cannot mint restaurant or rider identities by default.
- Added a fail-closed check to optional support LLM rewrites for new order statuses and UUIDs.
- Added `render.yaml` for a single Render API instance and managed PostgreSQL, with the required webhook secret and eval hook. Business-role registration and location history are disabled by default in that deployment template. Render prompts for the admin email and password.

## Deployment and operational items

- Render deployment has not been created. The blueprint uses free web and PostgreSQL plans; a Render account connection is needed before provisioning.
- Free Render web services can spin down after 15 minutes of inactivity, and free PostgreSQL expires after 30 days. This free configuration does not guarantee uninterrupted availability through January 31.
- The evaluator-facing eval actor route is enabled in the blueprint as requested. Turn it off after the evaluation or protect it at the edge.
- Before adding more API instances, replace the in-process SSE hub and limiter with shared infrastructure. Add location-history retention before enabling history in a long-running deployment.
- The public repository’s GitHub visibility/creation date and an incognito deployment URL are external checks; they cannot be established from this static code review.
