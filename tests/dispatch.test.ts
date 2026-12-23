import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dispatchOrder, expireOffer, handleJob, SEEN_KEY } from '../src/dispatch.js';
import { manualQueue, runJobs } from '../src/queue.js';
import { db, redis } from '../src/store.js';
import { type Actors, accept, auth, makeActors, makeApp, offersOf, ping, randomNear, readyOrder, restaurantPoint } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await db.end(); redis.disconnect(); });
beforeEach(() => { manualQueue.length = 0; });

const load = async (id: string) => Number((await db.query('SELECT load FROM riders WHERE user_id = $1', [id])).rows[0].load);
const offerRows = async (orderId: string) => (await db.query('SELECT * FROM offers WHERE order_id = $1 ORDER BY expires_at', [orderId])).rows;
const orderRow = async (id: string) => (await db.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const km = (n: number) => n / 111; // degrees of latitude per km

/** riders placed 0.5 km, 1 km, 2 km ... north of the restaurant */
async function scene(distancesKm: number[], capacity = 2) {
  const a = await makeActors(app, distancesKm.length, 1, 2, randomNear(), capacity);
  const r = await restaurantPoint(a.restaurants[0].id);
  for (let i = 0; i < distancesKm.length; i++) await ping(app, a.riders[i], r.lat + km(distancesKm[i]), r.lng);
  return a;
}

describe('rider locations', () => {
  it('stores pings and validates them', async () => {
    const a = await makeActors(app, 2, 0, 1, randomNear());
    expect((await ping(app, a.riders[0], 10, 20)).statusCode).toBe(200);
    expect((await ping(app, a.riders[0], 200, 20)).statusCode).toBe(400);
    expect((await ping(app, a.riders[1], 10, 20).then(() => ping(app, { id: a.riders[0].id, token: a.riders[1].token }, 10, 20))).statusCode).toBe(403);
    const asCustomer = await app.inject({ method: 'POST', url: `/api/riders/${a.riders[0].id}/location`, headers: auth(a.customers[0].token), payload: { lat: 1, lng: 1 } });
    expect(asCustomer.statusCode).toBe(403);
    const pos = await redis.geopos('riders:geo', a.riders[0].id);
    expect(Number(pos[0]![1])).toBeCloseTo(10, 3);
  });

  it('treats riders silent for 60 seconds as offline', async () => {
    const a = await scene([0.5]);
    await redis.zadd(SEEN_KEY, Date.now() - 61_000, a.riders[0].id);
    const order = await readyOrder(app, a);
    expect(await dispatchOrder(order.id)).toBe('no_rider');
    expect(await redis.zscore(SEEN_KEY, a.riders[0].id)).toBeNull(); // purged
    expect(await offerRows(order.id)).toHaveLength(0);
    await ping(app, a.riders[0], 1, 1); // coming back online
    expect(await redis.zscore(SEEN_KEY, a.riders[0].id)).not.toBeNull();
  });
});

describe('dispatch', () => {
  it('offers a READY order to the nearest rider only', async () => {
    const a = await scene([2, 0.5, 1]);
    const order = await readyOrder(app, a);
    expect(manualQueue.map((q) => q.job.type)).toEqual(['dispatch']);
    await runJobs();
    expect(await offersOf(app, a.riders[1])).toHaveLength(1);   // 0.5 km
    expect(await offersOf(app, a.riders[0])).toHaveLength(0);
    expect(await offersOf(app, a.riders[2])).toHaveLength(0);
    expect((await offerRows(order.id))).toHaveLength(1);
    expect(manualQueue.some((q) => q.job.type === 'expire')).toBe(true);
  });

  it('ignores riders outside the radius', async () => {
    const a = await scene([30]);
    const order = await readyOrder(app, a);
    await runJobs();
    expect(await offerRows(order.id)).toHaveLength(0);
    expect(manualQueue.some((q) => q.job.type === 'dispatch')).toBe(true); // retry scheduled
  });

  it('lets the offered rider accept, once, and nobody else', async () => {
    const a = await scene([0.5, 1]);
    const order = await readyOrder(app, a);
    await runJobs();
    const [offer] = await offersOf(app, a.riders[0]);
    expect((await accept(app, a.riders[1], offer.offer_id)).statusCode).toBe(403);
    const res = await accept(app, a.riders[0], offer.offer_id);
    expect(res.statusCode).toBe(200);
    expect(res.json().order.rider_id).toBe(a.riders[0].id);
    expect((await accept(app, a.riders[0], offer.offer_id)).statusCode).toBe(200); // repeat is harmless
    expect(await load(a.riders[0].id)).toBe(1);
    expect(await offersOf(app, a.riders[0])).toHaveLength(0);
    expect((await orderRow(order.id)).rider_id).toBe(a.riders[0].id);
  });

  it('moves to the next rider when the offer times out, and rejects the late accept', async () => {
    const a = await scene([0.5, 1]);
    const order = await readyOrder(app, a);
    await runJobs();
    const [offer] = await offersOf(app, a.riders[0]);
    await db.query("UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [offer.offer_id]);

    await runJobs(true); // expire job, then the new dispatch job
    await runJobs(true);
    expect(await load(a.riders[0].id)).toBe(0);                 // slot released
    expect(await offersOf(app, a.riders[1])).toHaveLength(1);   // next rider
    const late = await accept(app, a.riders[0], offer.offer_id);
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('OFFER_EXPIRED');
    expect((await orderRow(order.id)).rider_id).toBeNull();
  });

  it('rejects a late accept even before the expiry job has run', async () => {
    const a = await scene([0.5, 1]);
    await readyOrder(app, a);
    await runJobs();
    const [offer] = await offersOf(app, a.riders[0]);
    await db.query("UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [offer.offer_id]);
    const late = await accept(app, a.riders[0], offer.offer_id);
    expect(late.statusCode).toBe(409);
    expect(await load(a.riders[0].id)).toBe(0);
    expect(manualQueue.some((q) => q.job.type === 'dispatch')).toBe(true);
    await runJobs(true); // an old expire job arriving now does nothing
  });

  it('never gives a rider more orders than their capacity', async () => {
    const a = await scene([0.5], 2);
    const orders = [];
    for (let i = 0; i < 4; i++) orders.push(await readyOrder(app, a, i % 2));
    await runJobs();
    expect(await load(a.riders[0].id)).toBe(2);
    expect(await offersOf(app, a.riders[0])).toHaveLength(2);
    const waiting = (await Promise.all(orders.map((o) => offerRows(o.id)))).filter((r) => r.length === 0);
    expect(waiting).toHaveLength(2);
  });

  it('creates exactly one offer when the same order is dispatched 10 times at once', async () => {
    const a = await scene([0.5, 1, 1.5, 2, 2.5]);
    const order = await readyOrder(app, a);
    manualQueue.length = 0;
    await Promise.all(Array.from({ length: 10 }, () => dispatchOrder(order.id, { reschedule: false })));
    const rows = await offerRows(order.id);
    expect(rows.filter((r) => r.status === 'PENDING')).toHaveLength(1);
    const loads = await Promise.all(a.riders.map((r) => load(r.id)));
    expect(loads.reduce((x, y) => x + y, 0)).toBe(1);
  });

  it('gives each order to one rider and each rider no more than capacity, with everything at once', async () => {
    const riders = 12, ordersN = 30;
    const a = await makeActors(app, riders, 1, 3, randomNear(), 2);
    const r = await restaurantPoint(a.restaurants[0].id);
    for (let i = 0; i < riders; i++) await ping(app, a.riders[i], r.lat + km(0.3 + i * 0.2), r.lng);
    const orders = await Promise.all(Array.from({ length: ordersN }, (_, i) => readyOrder(app, a, i % 3)));

    await runJobs(); // 30 dispatch jobs in parallel
    // every rider tries to accept everything they were offered, twice, at the same time
    await Promise.all(a.riders.map(async (rider) => {
      const offers = await offersOf(app, rider);
      await Promise.all(offers.flatMap((o) => [accept(app, rider, o.offer_id), accept(app, rider, o.offer_id)]));
    }));
    await runJobs(true);

    const ids = orders.map((o) => o.id);
    const dup = await db.query(
      "SELECT order_id FROM offers WHERE order_id = ANY($1) AND status IN ('PENDING','ACCEPTED') GROUP BY order_id HAVING count(*) > 1", [ids]);
    expect(dup.rowCount).toBe(0);
    const perRider = await db.query(
      "SELECT rider_id, count(*)::int AS n FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL GROUP BY rider_id", [ids]);
    for (const row of perRider.rows) expect(row.n).toBeLessThanOrEqual(2);
    // the load counter matches reality: pending offers + assigned orders
    for (const rider of a.riders) {
      const real = await db.query(
        `SELECT (SELECT count(*) FROM offers WHERE rider_id = $1 AND status = 'PENDING')
              + (SELECT count(*) FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')) AS n`, [rider.id]);
      expect(await load(rider.id)).toBe(Number(real.rows[0].n));
      expect(await load(rider.id)).toBeLessThanOrEqual(2);
    }
    expect(perRider.rows.reduce((s, x) => s + x.n, 0)).toBeGreaterThan(0);
  });

  it('is consistent when accept and expiry race', async () => {
    for (let i = 0; i < 8; i++) {
      const a = await scene([0.5]);
      const order = await readyOrder(app, a);
      await runJobs();
      const [offer] = await offersOf(app, a.riders[0]);
      await db.query("UPDATE offers SET expires_at = clock_timestamp() + interval '40 milliseconds' WHERE id = $1", [offer.offer_id]);
      await new Promise((r) => setTimeout(r, 35));
      const [res] = await Promise.all([accept(app, a.riders[0], offer.offer_id), expireOffer(offer.offer_id)]);
      const row = await orderRow(order.id);
      const states = (await offerRows(order.id)).map((o) => o.status);
      if (res.statusCode === 200) {
        expect(row.rider_id).toBe(a.riders[0].id);
        expect(await load(a.riders[0].id)).toBe(1);
        expect(states).toEqual(['ACCEPTED']);
      } else {
        expect(res.statusCode).toBe(409);
        expect(row.rider_id).toBeNull();
        expect(await load(a.riders[0].id)).toBe(0);
        expect(states).toEqual(['EXPIRED']);
      }
    }
  });
});

describe('order lifecycle and capacity', () => {
  it('cancelling a READY order voids the offer and frees the rider', async () => {
    const a = await scene([0.5]);
    const order = await readyOrder(app, a);
    await runJobs();
    expect(await load(a.riders[0].id)).toBe(1);
    const res = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/status`, headers: auth(a.restaurants[0].token), payload: { status: 'CANCELLED' } });
    expect(res.statusCode).toBe(200);
    expect(await load(a.riders[0].id)).toBe(0);
    expect((await offerRows(order.id))[0].status).toBe('CANCELLED');
    expect(await offersOf(app, a.riders[0])).toHaveLength(0);
  });

  it('delivering an order frees a slot and the next waiting order is offered', async () => {
    const a = await scene([0.5], 1);
    const one = await readyOrder(app, a, 0);
    const two = await readyOrder(app, a, 1);
    await runJobs(); // both are dispatched at the same moment; whichever wins the rider's one slot gets the offer
    const [offer] = await offersOf(app, a.riders[0]);
    const winner = offer.order_id;
    const waiting = winner === one.id ? two.id : one.id;
    expect(await offerRows(waiting)).toHaveLength(0);            // rider is full
    await accept(app, a.riders[0], offer.offer_id);
    const set = (status: string) => app.inject({ method: 'POST', url: `/api/orders/${winner}/status`, headers: auth(a.riders[0].token), payload: { status } });
    expect((await set('PICKED_UP')).statusCode).toBe(200);
    expect((await set('DELIVERED')).statusCode).toBe(200);
    expect(await load(a.riders[0].id)).toBe(0);

    await redis.del('lock:drain');
    await runJobs(true);
    await runJobs(true);
    expect((await offersOf(app, a.riders[0]))[0]?.order_id).toBe(waiting);
  });

  it('the safety-net sweep repairs an order whose queue message was lost', async () => {
    const a = await scene([0.5]);
    const order = await readyOrder(app, a);
    manualQueue.length = 0; // the dispatch message "got lost"
    const { sweep } = await import('../src/dispatch.js');
    await sweep({ onlyOrders: [order.id] }); // scoped, so leftovers from other runs cannot interfere
    expect(await offerRows(order.id)).toHaveLength(1);
  });

  it('stops retrying an order that has waited too long', async () => {
    const a = await scene([0.5]);
    const order = await readyOrder(app, a);
    await db.query("UPDATE orders SET created_at = now() - interval '31 minutes' WHERE id = $1", [order.id]);
    expect(await dispatchOrder(order.id)).toBe('skipped');
    expect(await offerRows(order.id)).toHaveLength(0);
  });

  it('handleJob ignores jobs for orders that are gone or not ready', async () => {
    await handleJob({ type: 'dispatch', orderId: '00000000-0000-4000-8000-000000000000' });
    await handleJob({ type: 'expire', offerId: '00000000-0000-4000-8000-000000000000' });
  });
});
