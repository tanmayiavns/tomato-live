# Tomato Live

Order dispatch and live tracking backend.

## Deploy to Vercel (Neon + Upstash)
You need Node.js 22 or newer, Git, and accounts on GitHub, Vercel, Neon and Upstash.

1. Push this folder to a public GitHub repo. Never commit `.env`.
2. Create a Neon database and an Upstash Redis database in the same region.
3. Copy `.env.example` to `.env` (Windows: `copy .env.example .env`). Set:
   - `DATABASE_URL`: Neon's **pooled** connection string
   - `REDIS_URL`: Upstash's `rediss://` URL (not the REST URL)
   - `JWT_SECRET`: a long random string
4. Create the tables: `npm install` then `npm run migrate`
5. In Vercel, import the GitHub repo and add these environment variables:
   `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_HOOKS=true`.
   Set the function region close to your databases.
6. Deploy, then open `https://<your-app>.vercel.app/health` (should show `{"status":"ok"}`) and `/docs`.

## Run locally (optional, needs Docker)
```
cp .env.example .env
docker compose up -d
npm install
npm run migrate
npm run dev
```
API docs: http://localhost:3000/docs

## Admin login
Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`, then run `npm run seed:admin`. Log in with `POST /api/auth/login`.

## Tests
Tests use the database in `.env` and create their own throwaway users, restaurants and orders, so point `.env` at a local or test database.
```
npm test
```

## Orders and payments (Day 2)
| Route | Who | Notes |
| --- | --- | --- |
| `POST /api/orders` | customer | Body: `restaurant_id`, `items` [{name, price, quantity}], `delivery` {lat, lng}. Send an `Idempotency-Key` header. The total is computed by the server. |
| `GET /api/orders/:id` | owner, assigned rider, admin | |
| `POST /api/orders/:id/status` | by transition | Body: `{"status": "ACCEPTED"}`. Illegal moves return 409, wrong role 403. |
| `POST /api/payments/webhook` | payment provider | Signed with `X-Signature: t=<unix>,v1=<hmac>`. A repeated event id returns 200 with `duplicate: true`. |

Transitions: PLACED to ACCEPTED (restaurant, only after payment) to READY (restaurant) to PICKED_UP (assigned rider) to DELIVERED (assigned rider). Cancellation: customer while PLACED; restaurant while PLACED, ACCEPTED or READY; admin any time before pickup.

## Day 2: orders, state machine, payments
- `POST /api/orders` (customer, `Idempotency-Key` header): body `{restaurant_id, items:[{name, price, quantity}], delivery:{lat,lng}}`. The total is computed on the server. Without `delivery`, the customer's saved location is used.
- `POST /api/orders/:id/status` body `{status}`. Legal moves: PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED. ACCEPTED needs a successful payment.
- Cancel: customer while PLACED; restaurant or admin while PLACED, ACCEPTED or READY.
- `POST /api/payments/webhook`: header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Bad or stale signature: 401. Repeated event id: 200, nothing changes. Wrong amount: 400.
- Admin user: set `ADMIN_EMAIL` and `ADMIN_PASSWORD`, then run `npm run seed:admin`.
- Tests: copy `.env.example` to `.env`, run `npm run migrate`, then `npm test`.

## Day 3: rider locations and dispatch
- `POST /api/riders/:id/location` `{lat, lng}` (rider token). Stored in Redis only (GEO set + last-seen sorted set). A rider silent for 60 s is offline and is never offered orders.
- `GET /api/riders/:id/offers` lists open offers. `POST /api/riders/:id/offers/:offerId/accept` takes one.
- When an order becomes READY, a `dispatch` job is queued. The consumer offers it to the nearest online rider within 5 km who has a free slot. The offer lasts 30 s. A second queued job expires it and offers the order to the next rider.
- Queue: Vercel Queues in production (`api/queue/dispatch.ts`, trigger in `vercel.json`), in-process timers locally, a manual queue in tests.
- No double assignment: every path locks the order row first. One partial unique index allows one pending offer per order. A rider slot is reserved with `UPDATE riders SET load = load + 1 WHERE load < capacity`, backed by a CHECK constraint.
- A late accept returns 409 `OFFER_EXPIRED`. Accept and expiry cannot both win, because they lock the same order row.
- Safety net: `POST /api/internal/sweep` (admin token, or `CRON_SECRET`) re-runs anything a lost message left behind.
- Settings (optional env vars): `OFFER_TTL_SECONDS` (30), `DISPATCH_RADIUS_KM` (5), `OFFLINE_SECONDS` (60), `CRON_SECRET`.

### Running the tests safely
Tests create real orders and riders. Do not run them against the database that graders will use. Create a second Neon database (for example `tomato_test`), run `npm run migrate` with its URL, and put it in `.env` as `TEST_DATABASE_URL=...`. Tests use it automatically. Orders unassigned for more than 30 minutes (`ORDER_MAX_WAIT_MINUTES`) are no longer retried.

## Day 4: live tracking, ETA, AI support
### Tracking: `GET /api/orders/:id/track` (Server-Sent Events)
Auth: `Authorization: Bearer <jwt>` or `?token=<jwt>` (browsers' EventSource cannot set headers). Allowed: the order's customer, restaurant, assigned rider, and admins.
Every message is `data: <json>` with a `type` field:
| type | when | fields |
| --- | --- | --- |
| `snapshot` | first message | `order {id, status, payment_status, total, rider_id}`, `rider {id, lat, lng, updated_at}` or null, `eta_seconds`, `eta_at` |
| `status` | the order changes status | `status`, `rider_id`, `eta_seconds`, `eta_at` |
| `rider_assigned` | a rider accepts | `rider_id`, `eta_seconds` |
| `location` | the assigned rider pings (every 5 s) | `rider_id`, `lat`, `lng`, `ts`, `eta_seconds` |
| `eta` | after each location | `eta_seconds`, `eta_at` |
| `reconnect` | after about 280 s | reconnect to continue (a new snapshot follows) |
The stream closes after DELIVERED or CANCELLED. A `: ping` comment is sent every 15 s.
ETA: straight-line distance x 1.3 at 20 km/h. Before pickup it adds the ride to the restaurant, 2 minutes for pickup, and kitchen time (15 min after acceptance, counting down).
Events travel over Redis pub/sub, so any server instance can serve any stream.

### AI support: `POST /api/support/ask`
Body `{question, order_id?}` (customer, or admin with an `order_id`). The assistant can only call three read-only tools, scoped to the caller: `list_my_orders`, `get_order`, `get_delay_analysis`.
- With `ANTHROPIC_API_KEY` set, a Claude model decides which tools to call. The answer is discarded and replaced with fixed wording if the model looked nothing up, or cites an order id it never saw, or the model call fails.
- Without a key, the same tools run and the answer uses fixed wording built from the live data. The response says which one was used in `mode` (`llm` or `rules`).
- An order that does not exist, or belongs to someone else, gets "I can't find that order". Nothing about it is revealed.

### Delay reasons for ops: `GET /api/ops/delays` (admin)
Each active order gets one reason code: `ON_TIME`, `AWAITING_PAYMENT`, `RESTAURANT_NOT_ACCEPTING`, `KITCHEN_SLOW`, `NO_RIDER_AVAILABLE`, `OFFERS_NOT_ACCEPTED`, `RIDER_OFFLINE`, `RIDER_SLOW_TO_RESTAURANT`, `SLOW_DELIVERY`, `OVER_SLA`, with evidence and a timeline. The response also counts orders per reason.
