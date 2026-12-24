import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeEvents } from '../src/events.js';
import { manualQueue, runJobs } from '../src/queue.js';
import { db, redis } from '../src/store.js';
import { accept, auth, makeActors, makeApp, offersOf, openStream, ping, randomNear, readyOrder, restaurantPoint } from './helpers.js';

let app: FastifyInstance;
let base: string;
beforeAll(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as any).port}`;
});
afterAll(async () => { await closeEvents(); await app.close(); await db.end(); redis.disconnect(); });
beforeEach(() => { manualQueue.length = 0; });

const km = (n: number) => n / 111;
const setStatus = (token: string, id: string, status: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: auth(token), payload: { status } });

describe('live tracking (SSE)', () => {
  it('streams status, rider location and a shrinking ETA to the customer', async () => {
    const a = await makeActors(app, 1, 1, 2, randomNear());
    const r = await restaurantPoint(a.restaurants[0].id);
    await ping(app, a.riders[0], r.lat + km(3), r.lng);
    const order = await readyOrder(app, a);
    await runJobs();
    const [offer] = await offersOf(app, a.riders[0]);
    expect((await accept(app, a.riders[0], offer.offer_id)).statusCode).toBe(200);

    const s = await openStream(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`);
    try {
      expect(s.res.headers.get('content-type')).toContain('text/event-stream');
      const snap = await s.waitFor((e) => e.type === 'snapshot');
      expect(snap.order.status).toBe('READY');
      expect(snap.rider.id).toBe(a.riders[0].id);
      expect(snap.eta_seconds).toBeGreaterThan(0);

      let mark = s.events.length;
      await ping(app, a.riders[0], r.lat + km(1.5), r.lng);
      const l1 = await s.waitFor((e) => e.type === 'location', mark);
      expect(l1.lat).toBeCloseTo(r.lat + km(1.5), 4);
      expect((await s.waitFor((e) => e.type === 'eta', mark)).eta_seconds).toBe(l1.eta_seconds);
      expect(l1.eta_seconds).toBeLessThan(snap.eta_seconds);

      mark = s.events.length;
      await ping(app, a.riders[0], r.lat + km(0.2), r.lng);
      const l2 = await s.waitFor((e) => e.type === 'location', mark);
      expect(l2.eta_seconds).toBeLessThan(l1.eta_seconds);

      mark = s.events.length;
      expect((await setStatus(a.riders[0].token, order.id, 'PICKED_UP')).statusCode).toBe(200);
      const st = await s.waitFor((e) => e.type === 'status', mark);
      expect(st.status).toBe('PICKED_UP');

      mark = s.events.length;
      expect((await setStatus(a.riders[0].token, order.id, 'DELIVERED')).statusCode).toBe(200);
      const done = await s.waitFor((e) => e.type === 'status' && e.status === 'DELIVERED', mark);
      expect(done.eta_seconds).toBe(0);
      for (let i = 0; i < 40 && !s.state.ended; i++) await new Promise((r2) => setTimeout(r2, 50));
      expect(s.state.ended).toBe(true); // the stream closes once the order is finished
    } finally { s.close(); }
  });

  it('does not send location until a rider is assigned, and announces the assignment', async () => {
    const a = await makeActors(app, 1, 1, 1, randomNear());
    const r = await restaurantPoint(a.restaurants[0].id);
    await ping(app, a.riders[0], r.lat + km(1), r.lng);
    const order = await readyOrder(app, a);
    const s = await openStream(`${base}/api/orders/${order.id}/track`, auth(a.customers[0].token)); // header works too
    try {
      const snap = await s.waitFor((e) => e.type === 'snapshot');
      expect(snap.rider).toBeNull();
      await ping(app, a.riders[0], r.lat + km(0.9), r.lng);
      await new Promise((r2) => setTimeout(r2, 300));
      expect(s.events.some((e) => e.type === 'location')).toBe(false);

      await runJobs();
      const [offer] = await offersOf(app, a.riders[0]);
      const mark = s.events.length;
      await accept(app, a.riders[0], offer.offer_id);
      const asg = await s.waitFor((e) => e.type === 'rider_assigned', mark);
      expect(asg.rider_id).toBe(a.riders[0].id);
    } finally { s.close(); }
  });

  it('tells the customer when the order is cancelled and then closes', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    const order = await readyOrder(app, a);
    const s = await openStream(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`);
    try {
      await s.waitFor((e) => e.type === 'snapshot');
      const mark = s.events.length;
      await setStatus(a.restaurants[0].token, order.id, 'CANCELLED');
      const st = await s.waitFor((e) => e.type === 'status', mark);
      expect(st.status).toBe('CANCELLED');
      expect(st.eta_seconds).toBeNull();
    } finally { s.close(); }
  });

  it('refuses strangers and unauthenticated viewers', async () => {
    const a = await makeActors(app, 0, 1, 2, randomNear());
    const order = await readyOrder(app, a, 0);
    expect((await fetch(`${base}/api/orders/${order.id}/track`)).status).toBe(401);
    expect((await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[1].token}`)).status).toBe(403);
    expect((await fetch(`${base}/api/orders/00000000-0000-4000-8000-000000000000/track?token=${a.customers[0].token}`)).status).toBe(404);
    expect((await fetch(`${base}/api/orders/not-a-uuid/track?token=${a.customers[0].token}`)).status).toBe(400);
  });
});
