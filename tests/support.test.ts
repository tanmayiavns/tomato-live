import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { analyzeOrder } from '../src/delays.js';
import { SEEN_KEY } from '../src/dispatch.js';
import { manualQueue, runJobs } from '../src/queue.js';
import { type LlmFn, setSupportLlm } from '../src/support.js';
import { db, redis } from '../src/store.js';
import { accept, auth, makeActors, makeAdmin, makeApp, offersOf, orderBody, ping, placeOrder, randomNear, readyOrder, restaurantPoint, sendWebhook, paymentEvent, ORDER_TOTAL } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { setSupportLlm(null); await app.close(); await db.end(); redis.disconnect(); });
beforeEach(() => { manualQueue.length = 0; setSupportLlm(null); });

const ask = (token: string, body: object) => app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(token), payload: body });
const ageEvent = (orderId: string, type: string, minutes: number) =>
  db.query("UPDATE order_events SET created_at = now() - $3 * interval '1 minute' WHERE order_id = $1 AND type = $2", [orderId, type, minutes]);
const ageOrder = (orderId: string, minutes: number) =>
  db.query("UPDATE orders SET created_at = now() - $2 * interval '1 minute' WHERE id = $1", [orderId, minutes]);
const code = async (orderId: string) => (await analyzeOrder(orderId))!;
const place = async (a: any) => (await placeOrder(app, a)).order as { id: string };

describe('delay classification', () => {
  it('names the stage that is holding an order up', async () => {
    const a = await makeActors(app, 1, 1, 1, randomNear());
    const r = await restaurantPoint(a.restaurants[0].id);

    // fresh order: on time
    const unpaid = await place(a);
    const fresh = await code(unpaid.id);
    expect(fresh).toMatchObject({ late: false, reason_code: 'ON_TIME' });

    await ageOrder(unpaid.id, 10);
    expect((await code(unpaid.id)).reason_code).toBe('AWAITING_PAYMENT');

    // paid but not accepted
    const paid = await place(a);
    await sendWebhook(app, paymentEvent(paid.id, ORDER_TOTAL));
    await ageEvent(paid.id, 'PAYMENT_SUCCEEDED', 10);
    expect((await code(paid.id)).reason_code).toBe('RESTAURANT_NOT_ACCEPTING');

    // accepted long ago
    const slow = await place(a);
    await sendWebhook(app, paymentEvent(slow.id, ORDER_TOTAL));
    await app.inject({ method: 'POST', url: `/api/orders/${slow.id}/status`, headers: auth(a.restaurants[0].token), payload: { status: 'ACCEPTED' } });
    await ageEvent(slow.id, 'STATUS_ACCEPTED', 25);
    const kitchen = await code(slow.id);
    expect(kitchen).toMatchObject({ late: true, reason_code: 'KITCHEN_SLOW' });
    expect(kitchen.evidence[0]).toContain('25');

    // ready, nobody has been asked
    const ready = await readyOrder(app, a);
    await ageEvent(ready.id, 'STATUS_READY', 5);
    expect((await code(ready.id)).reason_code).toBe('NO_RIDER_AVAILABLE');

    // everything fine overall, but over the delivery-time limit
    const old = await place(a);
    await sendWebhook(app, paymentEvent(old.id, ORDER_TOTAL));
    await app.inject({ method: 'POST', url: `/api/orders/${old.id}/status`, headers: auth(a.restaurants[0].token), payload: { status: 'ACCEPTED' } });
    await ageOrder(old.id, 50);
    expect((await code(old.id)).reason_code).toBe('OVER_SLA');
    void r;
  });

  it('tells apart riders who did not answer, went offline, or are slow on the road', async () => {
    const a = await makeActors(app, 2, 1, 2, randomNear());
    const r = await restaurantPoint(a.restaurants[0].id);
    await ping(app, a.riders[0], r.lat + 0.004, r.lng);
    await ping(app, a.riders[1], r.lat + 0.03, r.lng); // far away, so rider 0 is the nearest

    // offer expired, nobody else around
    const ignored = await readyOrder(app, a, 0);
    await runJobs();
    const [offer] = await offersOf(app, a.riders[0]);
    await db.query("UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [offer.offer_id]);
    await runJobs(true); await runJobs(true);
    await ageEvent(ignored.id, 'STATUS_READY', 5);
    expect((await code(ignored.id)).reason_code).toBe('OFFERS_NOT_ACCEPTED');
    await app.inject({ method: 'POST', url: `/api/orders/${ignored.id}/status`, headers: auth(a.restaurants[0].token), payload: { status: 'CANCELLED' } });
    manualQueue.length = 0;

    // a rider takes an order and then goes quiet
    await ping(app, a.riders[1], r.lat + 0.004, r.lng);
    await ping(app, a.riders[0], r.lat + 0.02, r.lng);
    const quiet = await readyOrder(app, a, 1);
    await runJobs();
    const o2 = (await offersOf(app, a.riders[1])).find((x) => x.order_id === quiet.id)!;
    await accept(app, a.riders[1], o2.offer_id);
    await redis.zrem(SEEN_KEY, a.riders[1].id);
    expect((await code(quiet.id)).reason_code).toBe('RIDER_OFFLINE');

    // back online, picks up, then takes far too long
    await ping(app, a.riders[1], r.lat + 0.004, r.lng);
    await app.inject({ method: 'POST', url: `/api/orders/${quiet.id}/status`, headers: auth(a.riders[1].token), payload: { status: 'PICKED_UP' } });
    await ageEvent(quiet.id, 'STATUS_PICKED_UP', 40);
    const transit = await code(quiet.id);
    expect(transit).toMatchObject({ late: true, reason_code: 'SLOW_DELIVERY' });
    expect(transit.timeline.map((t) => t.event)).toContain('ORDER_ASSIGNED');
  });

  it('gives ops a list of active orders with counts per reason, for admins only', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    const o = await readyOrder(app, a);
    await ageEvent(o.id, 'STATUS_READY', 6);
    const admin = await makeAdmin(app);
    const res = await app.inject({ method: 'GET', url: '/api/ops/delays?limit=200', headers: auth(admin.token) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary.NO_RIDER_AVAILABLE).toBeGreaterThanOrEqual(1);
    expect(body.orders.length).toBeLessThanOrEqual(200);
    expect(Object.values(body.summary).reduce((x: number, y) => x + (y as number), 0)).toBe(body.active_orders);
    expect((await app.inject({ method: 'GET', url: '/api/ops/delays', headers: auth(a.customers[0].token) })).statusCode).toBe(403);
  });
});

describe('support assistant, fixed-wording mode', () => {
  it('says so when the customer has no orders', async () => {
    const a = await makeActors(app, 0, 0, 1, randomNear());
    const res = await ask(a.customers[0].token, { question: 'Where is my order?' });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer).toContain("can't find any orders");
    expect(res.json().order).toBeNull();
  });

  it('reports the real status and arrival time', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    const o = await readyOrder(app, a);
    const body = (await ask(a.customers[0].token, { question: 'where is my order?' })).json();
    expect(body.mode).toBe('rules');
    expect(body.order).toMatchObject({ id: o.id, status: 'READY' });
    expect(body.answer).toContain('finding a rider');
    expect(body.answer).toMatch(/about \d+ minutes?/);
    expect(body.tools_called).toContain('get_order');
  });

  it('explains a delay using the classified reason', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    const o = await readyOrder(app, a);
    await ageEvent(o.id, 'STATUS_READY', 6);
    const body = (await ask(a.customers[0].token, { question: 'Why is it late?', order_id: o.id })).json();
    expect(body.delay).toMatchObject({ late: true, reason_code: 'NO_RIDER_AVAILABLE' });
    expect(body.answer).toContain('running late');
    expect(body.answer).toContain('No rider is available');
    expect(body.tools_called).toContain('get_delay_analysis');

    const fresh = await readyOrder(app, a);
    const ok = (await ask(a.customers[0].token, { question: 'why is it late', order_id: fresh.id })).json();
    expect(ok.answer).toContain('on schedule');
  });

  it('never reveals or invents anything about an order that is not theirs, or does not exist', async () => {
    const a = await makeActors(app, 0, 1, 2, randomNear());
    const mine = await readyOrder(app, a, 0);
    const other = (await ask(a.customers[1].token, { question: 'Where is my order?', order_id: mine.id })).json();
    expect(other.order).toBeNull();
    expect(other.answer).toContain("can't find that order");
    expect(other.answer).not.toMatch(/ready|rider|minute/i);
    const ghost = (await ask(a.customers[0].token, { question: 'status?', order_id: '00000000-0000-4000-8000-000000000000' })).json();
    expect(ghost.order).toBeNull();
    expect(ghost.answer).toContain("can't find that order");
  });

  it('validates input', async () => {
    const a = await makeActors(app, 0, 0, 1, randomNear());
    expect((await ask(a.customers[0].token, { question: '' })).statusCode).toBe(400);
    expect((await ask(a.customers[0].token, { question: 'hi', order_id: 'nope' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/support/ask', payload: { question: 'hi' } })).statusCode).toBe(401);
    const restaurantTry = await makeActors(app, 0, 1, 0, randomNear());
    expect((await ask(restaurantTry.restaurants[0].token, { question: 'hi' })).statusCode).toBe(403);
  });
});

describe('support assistant, language model mode', () => {
  const scripted = (steps: any[]) => {
    const requests: any[] = [];
    const fn: LlmFn = async (req) => { requests.push(JSON.parse(JSON.stringify(req.messages))); return steps[Math.min(requests.length - 1, steps.length - 1)]; };
    return { fn, requests };
  };
  const toolUse = (name: string, input: object) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name, input }] });
  const text = (t: string) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });

  it('uses the tools, and the model only sees real data', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    const o = await readyOrder(app, a);
    const m = scripted([toolUse('get_order', { order_id: o.id }), text('Your order is ready and we are looking for a rider.')]);
    setSupportLlm(m.fn);
    const body = (await ask(a.customers[0].token, { question: 'where is it?' })).json();
    expect(body.mode).toBe('llm');
    expect(body.answer).toBe('Your order is ready and we are looking for a rider.');
    expect(body.tools_called).toEqual(['get_order']);
    expect(body.order.status).toBe('READY');
    const toolResult = m.requests[1].at(-1).content[0].content;
    expect(JSON.parse(toolResult)).toMatchObject({ order_id: o.id, status: 'READY', rider_assigned: false });
  });

  it('gets "not found" from the tool when it asks about someone else\'s order', async () => {
    const a = await makeActors(app, 0, 1, 2, randomNear());
    const mine = await readyOrder(app, a, 0);
    const m = scripted([toolUse('get_order', { order_id: mine.id }), text('I could not find that order.')]);
    setSupportLlm(m.fn);
    const body = (await ask(a.customers[1].token, { question: 'where is it?' })).json();
    expect(JSON.parse(m.requests[1].at(-1).content[0].content)).toMatchObject({ error: 'order_not_found' });
    expect(body.order).toBeNull();
    expect(JSON.stringify(m.requests)).not.toContain('"status":"READY"');
  });

  it('falls back to fixed wording when the model answers without looking anything up', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    await readyOrder(app, a);
    setSupportLlm(scripted([text('Your order was delivered an hour ago!')]).fn);
    const body = (await ask(a.customers[0].token, { question: 'where is it?' })).json();
    expect(body.mode).toBe('rules');
    expect(body.answer).not.toContain('delivered');
    expect(body.order.status).toBe('READY');
  });

  it('falls back when the model quotes an order id it never saw, or the model fails', async () => {
    const a = await makeActors(app, 0, 1, 1, randomNear());
    const o = await readyOrder(app, a);
    setSupportLlm(scripted([toolUse('get_order', { order_id: o.id }), text('Order 11111111-2222-4333-8444-555555555555 is on its way.')]).fn);
    expect((await ask(a.customers[0].token, { question: 'where is it?' })).json().mode).toBe('rules');
    setSupportLlm(async () => { throw new Error('model down'); });
    const body = (await ask(a.customers[0].token, { question: 'where is it?' })).json();
    expect(body.mode).toBe('rules');
    expect(body.order.status).toBe('READY');
  });
});
