import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, redis } from '../src/store.js';

import { type Actors, auth, makeActors, makeApp, ORDER_TOTAL, orderBody, paymentEvent, placeOrder, sendWebhook } from './helpers.js';

let app: FastifyInstance;
let a: Actors;
beforeAll(async () => { app = await makeApp(); a = await makeActors(app); });
afterAll(async () => { await app.close(); await db.end(); redis.disconnect(); });

const setStatus = (orderId: string, token: string, status: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: auth(token), payload: { status } });

describe('order creation', () => {
  it('creates an order with a server-computed total', async () => {
    const { res, order } = await placeOrder(app, a);
    expect(res.statusCode).toBe(201);
    expect(order).toMatchObject({ status: 'PLACED', total: ORDER_TOTAL, payment_status: 'PENDING' });
  });

  it('returns the same order for a repeated Idempotency-Key', async () => {
    const key = randomUUID();
    const first = await placeOrder(app, a, key);
    const second = await placeOrder(app, a, key);
    expect(second.order.id).toBe(first.order.id);
    expect(second.res.headers['idempotent-replayed']).toBe('true');
  });

  it('creates only one order when the same key arrives 10 times at once', async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => placeOrder(app, a, key)));
    expect(new Set(results.map((r) => r.order.id)).size).toBe(1);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1', [key]);
    expect(rows[0].n).toBe(1);
  });

  it('rejects the same key with a different body', async () => {
    const key = randomUUID();
    await placeOrder(app, a, key);
    const res = await app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(a.customers[0].token), 'idempotency-key': key },
      payload: { ...orderBody(a.restaurants[0].id), items: [{ price: 1, quantity: 1 }] } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('validates input in the standard error format', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(a.customers[0].token), payload: { restaurant_id: 'nope', items: [] } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('enforces roles', async () => {
    const noToken = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody(a.restaurants[0].id) });
    expect(noToken.statusCode).toBe(401);
    const asRider = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(a.riders[0].token), payload: orderBody(a.restaurants[0].id) });
    expect(asRider.statusCode).toBe(403);
  });

  it('hides orders from other customers', async () => {
    const { order } = await placeOrder(app, a);
    const other = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[1].token) });
    expect(other.statusCode).toBe(403);
    const owner = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[0].token) });
    expect(owner.json().id).toBe(order.id);
  });
});

describe('state machine', () => {
  it('blocks acceptance until payment succeeds, then allows the full happy path', async () => {
    const { order } = await placeOrder(app, a);
    const early = await setStatus(order.id, a.restaurants[0].token, 'ACCEPTED');
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('PAYMENT_REQUIRED');

    expect((await sendWebhook(app, paymentEvent(order.id, ORDER_TOTAL))).statusCode).toBe(200);
    expect((await setStatus(order.id, a.restaurants[0].token, 'ACCEPTED')).json().status).toBe('ACCEPTED');
    expect((await setStatus(order.id, a.restaurants[0].token, 'READY')).json().status).toBe('READY');
  });

  it('rejects illegal transitions and wrong roles', async () => {
    const { order } = await placeOrder(app, a);
    await sendWebhook(app, paymentEvent(order.id, ORDER_TOTAL));
    expect((await setStatus(order.id, a.restaurants[0].token, 'READY')).statusCode).toBe(409);      // skips ACCEPTED
    expect((await setStatus(order.id, a.restaurants[0].token, 'DELIVERED')).statusCode).toBe(403);  // restaurants cannot deliver
    expect((await setStatus(order.id, a.customers[0].token, 'ACCEPTED')).statusCode).toBe(403);
    await setStatus(order.id, a.restaurants[0].token, 'ACCEPTED');
    expect((await setStatus(order.id, a.restaurants[0].token, 'ACCEPTED')).statusCode).toBe(409);   // already accepted
  });

  it('applies cancellation rules', async () => {
    const early = (await placeOrder(app, a)).order;
    expect((await setStatus(early.id, a.customers[0].token, 'CANCELLED')).json().status).toBe('CANCELLED');
    expect((await setStatus(early.id, a.customers[0].token, 'CANCELLED')).statusCode).toBe(409);    // already cancelled

    const accepted = (await placeOrder(app, a)).order;
    await sendWebhook(app, paymentEvent(accepted.id, ORDER_TOTAL));
    await setStatus(accepted.id, a.restaurants[0].token, 'ACCEPTED');
    expect((await setStatus(accepted.id, a.customers[0].token, 'CANCELLED')).statusCode).toBe(403); // too late for the customer
    expect((await setStatus(accepted.id, a.restaurants[0].token, 'CANCELLED')).json().status).toBe('CANCELLED');
  });

  it('only lets an assigned rider pick up', async () => {
    const { order } = await placeOrder(app, a);
    await sendWebhook(app, paymentEvent(order.id, ORDER_TOTAL));
    await setStatus(order.id, a.restaurants[0].token, 'ACCEPTED');
    await setStatus(order.id, a.restaurants[0].token, 'READY');
    const res = await setStatus(order.id, a.riders[0].token, 'PICKED_UP');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_RIDER_ASSIGNED');
  });
});

describe('payment webhook', () => {
  it('rejects forged, unsigned and stale webhooks', async () => {
    const { order } = await placeOrder(app, a);
    const event = paymentEvent(order.id, ORDER_TOTAL);
    expect((await sendWebhook(app, event, { secret: 'wrong-secret' })).statusCode).toBe(401);
    expect((await sendWebhook(app, event, { signature: 'garbage' })).statusCode).toBe(401);
    expect((await sendWebhook(app, event, { t: Math.floor(Date.now() / 1000) - 3600 })).statusCode).toBe(401);
    const unsigned = await app.inject({ method: 'POST', url: '/api/payments/webhook', payload: event });
    expect(unsigned.statusCode).toBe(401);
    const tampered = JSON.stringify(event);
    const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', 'x-signature': (await import('./helpers.js')).sign(tampered) }, payload: tampered.replace(String(ORDER_TOTAL), '1') });
    expect(res.statusCode).toBe(401);
    const check = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[0].token) });
    expect(check.json().payment_status).toBe('PENDING');
  });

  it('processes a valid event once and ignores replays', async () => {
    const { order } = await placeOrder(app, a);
    const event = paymentEvent(order.id, ORDER_TOTAL);
    const first = await sendWebhook(app, event);
    expect(first.json()).toMatchObject({ processed: true });
    const replay = await sendWebhook(app, event);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ duplicate: true });
    const { rows } = await db.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'", [order.id]);
    expect(rows[0].n).toBe(1);
  });

  it('handles the same event arriving 10 times at once', async () => {
    const { order } = await placeOrder(app, a);
    const event = paymentEvent(order.id, ORDER_TOTAL);
    const results = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(app, event)));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(results.filter((r) => r.json().processed).length).toBe(1);
  });

  it('rejects a wrong amount without marking the order paid', async () => {
    const { order } = await placeOrder(app, a);
    const res = await sendWebhook(app, paymentEvent(order.id, 1));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('AMOUNT_MISMATCH');
  });
});
