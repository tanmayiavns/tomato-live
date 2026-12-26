# Tomato Live

Backend for order dispatch and live tracking: orders, a payment webhook, rider locations, queue-driven dispatch with 30-second offers, live tracking over SSE with an ETA, and an AI support endpoint.

- **API docs (OpenAPI):** `/docs` (raw JSON at `/docs/json`)
- **Stack:** Node.js 22, TypeScript, Fastify, PostgreSQL (Neon), Redis (Upstash), Vercel Queues, deployed on Vercel.

## Architecture
```
 customer / restaurant / rider / payment provider
                     |
              Fastify API (JWT roles, validation, one error format, rate limits)
        orders & payments     riders              tracking (SSE)    support
              |                  |                      ^              |
              |             Redis: GEO + last-seen      | Redis pub/sub|
              v                  v                      |              v
        PostgreSQL  <---- dispatch module ----> Vercel Queue     read-only tools
   (orders, offers, riders.load)         (dispatch / expire / drain jobs)
                                               |
                                    api/queue/dispatch.ts (consumer)
```
- **PostgreSQL decides who owns what.** Redis only suggests nearby riders, carries events and counts rate limits. A stale Redis entry or a duplicated queue message can never cause a double assignment.
- **Dispatch never runs inside an HTTP request.** The API only puts a message on the queue (`src/queue.ts`); `api/queue/dispatch.ts` consumes it. If Vercel Queues ever rejects a message, the job runs in the background after the response (`waitUntil`) instead of being lost, and `POST /api/internal/sweep` repairs anything left behind.
- Modules: `auth`, `orders`, `payments`, `riders` (locations, offers, accept), `dispatch`, `queue`, `tracking`, `eta`, `delays`, `support`, `ratelimit`, `eval`.

## Required contract
| Route | Who | Notes |
| --- | --- | --- |
| `POST /api/orders` | customer | `Idempotency-Key` header. Body `{restaurant_id, items:[{name, price, quantity}], delivery:{lat,lng}}`. Total is computed on the server. Without `delivery`, the customer's saved location is used. |
| `POST /api/orders/:id/status` | restaurant, rider, customer, admin | body `{status}` |
| `GET /api/orders/:id` | customer, restaurant, assigned rider, admin | includes `id`, `status`, `total` |
| `GET /api/orders/:id/track` | same | SSE, see below |
| `POST /api/riders/:id/location` | rider | `{lat, lng}` every 5 s |
| `GET /api/riders/:id/offers` | rider | `{offers:[{offer_id, order_id, expires_at, pickup, dropoff}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | 409 `OFFER_EXPIRED` if late |
| `POST /api/payments/webhook` | payment provider | signed, see below |
| `POST /api/support/ask` | customer, admin | AI support |
| `POST /api/eval/actors` | test hook | only when `EVAL_HOOKS=true` |

Also: `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/ops/delays` (admin), `POST /api/internal/sweep` (admin or `CRON_SECRET`), `GET /health`.
All errors look like `{"error": {"code", "message", "details"}}`.

## Order state machine
`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus `CANCELLED`.
- ACCEPTED: the restaurant, and only after payment succeeded (`409 PAYMENT_REQUIRED`). READY: the restaurant. PICKED_UP and DELIVERED: the assigned rider only.
- Cancel: the customer while PLACED; the restaurant or an admin while PLACED, ACCEPTED or READY. Cancelling voids open offers and frees the rider's slot.
- Anything else returns `409 ILLEGAL_TRANSITION`, a wrong role `403`.
- **Idempotent creation:** the same key and body returns the same order (even 10 at once, since the key is inserted in the order's own transaction). The same key with a different body is `422`.

## Payments
`POST /api/payments/webhook`, header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, secret in `WEBHOOK_SECRET`.
- The signature is checked over the raw bytes with a constant-time compare. Bad, missing or malformed: `401`. Timestamp more than 5 minutes off: `401` (stops replays of old captures).
- The event id is stored in the same transaction as the payment. A repeated event returns `200 {duplicate:true}` and changes nothing, even when 10 arrive at once.
- The amount must equal the order total, otherwise `400 AMOUNT_MISMATCH` and the order stays unpaid.

## Rider locations
Pings write to Redis only (`GEOADD` into one GEO set, plus a last-seen sorted set), never to the database. A rider silent for 60 seconds is offline: they are skipped at query time and removed by an atomic cleanup script. Pings also publish to the customers watching the rider's orders.

## Dispatch
1. READY puts a `dispatch` job on the queue.
2. The consumer finds online riders within 5 km (`GEOSEARCH`), nearest first, skipping riders who just let this order expire.
3. In one transaction it locks the order row, reserves a rider with `UPDATE riders SET load = load + 1 WHERE load < capacity`, and inserts a 30-second offer.
4. A delayed `expire` job closes unanswered offers, frees the slot and offers the order to the next rider. If nobody is free, the order is retried with backoff (2 s up to 15 s), and again whenever a slot frees up.

**How double assignment is prevented**
- Every path (dispatch, accept, expire, cancel, deliver) locks the **order row first**, then the offer, then the rider. One order can only be changed by one of them at a time, and the lock order cannot deadlock.
- A partial unique index allows only one `PENDING` offer per order.
- A rider's `load` counts pending offers plus assigned, undelivered orders. It is raised by a single conditional update, and a `CHECK (load <= capacity)` backs it up. A rider can never hold more than their capacity, even with parallel dispatch.
- Queue messages are at-least-once; running a job twice does nothing the second time.

**Accepting after the timeout:** the rider gets `409 OFFER_EXPIRED`. The offer expires by the clock (`expires_at`), so even if the expiry job has not run yet, accept notices it, expires the offer itself and frees the slot. Accept and expiry lock the same order row, so exactly one wins (tested by racing them).

**How location writes scale:** one Redis pipeline per ping and no database write. At 5,000 riders that is about 1,000 pings per second, which one Redis handles easily. Riders who carry orders cost one extra publish.

## Live tracking: `GET /api/orders/:id/track` (SSE)
Auth: `Authorization: Bearer <jwt>` or `?token=<jwt>` (browsers' EventSource cannot set headers).
Every message is `data: <json>` with a `type`:
| type | when | main fields |
| --- | --- | --- |
| `snapshot` | first | `order`, `rider {id, lat, lng, updated_at}` or null, `eta_seconds`, `eta_at` |
| `status` | order status changes | `status`, `eta_seconds` |
| `rider_assigned` | a rider accepts | `rider_id` |
| `location` | rider pings | `lat`, `lng`, `ts`, `eta_seconds` |
| `eta` | after each location | `eta_seconds`, `eta_at` |
| `reconnect` | about every 280 s | reconnect; a fresh snapshot follows |
The stream closes after DELIVERED or CANCELLED. Events travel over Redis pub/sub, so any server instance can serve any customer.
**ETA:** straight-line distance x 1.3 at 20 km/h. Before pickup it adds the ride to the restaurant, 2 minutes for pickup and the remaining kitchen time (15 minutes after acceptance).

## AI support and delay reasons
`POST /api/support/ask {question, order_id?}` answers "where is my order?" and "why is it late?" through three read-only tools (`list_my_orders`, `get_order`, `get_delay_analysis`) that only see the caller's own orders.
- With `ANTHROPIC_API_KEY`, a Claude model picks the tools. Its answer is thrown away and replaced by fixed wording if it looked nothing up, quoted an order id it never saw, or the call failed. Without a key, the same tools run with fixed wording. The response says which in `mode`.
- An unknown order, or one that is not the caller's, gets "I can't find that order". Nothing else is revealed.
- **Delay reasons for ops:** `GET /api/ops/delays` (admin) gives each active order one code (`ON_TIME`, `AWAITING_PAYMENT`, `RESTAURANT_NOT_ACCEPTING`, `KITCHEN_SLOW`, `NO_RIDER_AVAILABLE`, `OFFERS_NOT_ACCEPTED`, `RIDER_OFFLINE`, `RIDER_SLOW_TO_RESTAURANT`, `SLOW_DELIVERY`, `OVER_SLA`) with evidence and a timeline, and a count per code. The codes come from recorded events, never from the model.

## Rate limiting (bonus)
Generous limits that stop abuse but not a load test: login and register 60/min per address and answers to support 30/min per user (both counted in Redis, shared across servers), everything else 1,200/min per signed-in person (counted per server instance). Over the limit: `429 RATE_LIMITED` with `Retry-After` and `X-RateLimit-*` headers. Health checks, `/docs`, the eval hook and the webhook are never limited. If Redis is down, requests are allowed. `RATE_LIMIT=off` disables it.

## Run it
Needs Node.js 22+. Copy `.env.example` to `.env` and fill it in (see the table below).
```
npm install
npm run migrate        # create the tables
npm run dev            # http://localhost:3000, docs at /docs
npm test               # 54 tests
npm run simulate -- --base http://localhost:3000
```
Local Postgres and Redis: `docker compose up -d`.

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` | required |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` for the graders' tests |
| `EVAL_HOOKS` | `true` enables `POST /api/eval/actors` |
| `ANTHROPIC_API_KEY`, `SUPPORT_MODEL` | optional, enables the model in support |
| `CRON_SECRET` | optional, lets an external pinger call `/api/internal/sweep` |
| `OFFER_TTL_SECONDS` (30), `DISPATCH_RADIUS_KM` (5), `OFFLINE_SECONDS` (60), `ORDER_MAX_WAIT_MINUTES` (30) | dispatch tuning |
| `RATE_LIMIT`, `RATE_LIMIT_AUTH`, `RATE_LIMIT_SUPPORT`, `RATE_LIMIT_GENERAL` | rate limiting |
| `TEST_DATABASE_URL` | optional: run the tests against a separate database |

Admin user: set `ADMIN_EMAIL` and `ADMIN_PASSWORD`, then `npm run seed:admin`.

## Deploy to Vercel (Neon + Upstash)
1. Push to GitHub and import the repo in Vercel. `vercel.json` sets the framework to none: `api/index.ts` is the app, `api/queue/dispatch.ts` is the queue consumer, and a rewrite sends every other path to the app.
2. Create a Neon database (use the **pooled** connection string) and an Upstash Redis (the `rediss://` URL), in a region near your Vercel functions.
3. Run `npm run migrate` once with `DATABASE_URL` set.
4. Add the environment variables above in Vercel and deploy. `vercel.json` registers the queue consumer `api/queue/dispatch.ts` on the `dispatch` topic.
5. `vercel.json` pins the functions to Singapore (`sin1`), next to the databases. Keep Neon, Upstash and the functions in the same region; across oceans every query costs hundreds of milliseconds.
6. Check `/health` (`{"status":"ok"}`), then run `npm run simulate -- --base https://<your-app>.vercel.app --riders 5 --orders 5 --window 10` as a live check.

## Simulator (`npm run simulate`)
Options: `--riders --orders --window --capacity --poll` (seconds between a rider's offer checks, default 2) `--connections` (default 48) `--flaky 0.1` (drop 10% of requests on the client to prove the retries work).
Creates riders and restaurants through the eval hook, then runs the whole life of every order with moving riders that ping every 5 s, poll offers, accept, pick up and deliver (5% of offers are ignored, so expiry and re-offering are exercised). Requests that fail on the network are retried with backoff (order creation and payments are safe to retry because of the idempotency key and event id). Network failures are counted separately from server errors, so a bad connection cannot be mistaken for a server bug. It reports, and exits non-zero on: orders given to more than one rider, riders over capacity, and disagreement with the server. It also prints latencies per endpoint and follows the first three orders' live streams.
Locally: 100 riders and 300 orders in 60 s, every order delivered, zero double assignments, zero capacity violations.

## Tests
54 tests: state machine and idempotency (including 10 identical requests at once), forged, stale and replayed webhooks, dispatch (nearest rider, radius, offline riders, timeouts, late accepts, capacity, 10 parallel dispatches of one order, 30 orders and 12 riders at once, accept racing expiry), tracking (events and a shrinking ETA), ETA maths, delay classification, the support assistant (with a scripted model), and rate limits.

## Known limits
- One region and one city; the ETA is a straight-line estimate, not routing.
- Rate limiting for ordinary calls is counted per server instance, so the effective limit grows with the number of instances.
- Free hosting tiers (Neon, Upstash, Vercel) have their own usage limits.
