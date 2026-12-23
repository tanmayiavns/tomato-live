import { createHmac, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildApp } from '../src/buildApp.js';

export async function makeApp(): Promise<FastifyInstance> {
  const app = await buildApp(Fastify());
  await app.ready();
  return app;
}

export interface Actors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function makeActors(app: FastifyInstance, riders = 1, restaurants = 1, customers = 2): Promise<Actors> {
  const res = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders, restaurants, customers, near: { lat: 17.24, lng: 78.43 }, rider_capacity: 2 } });
  return res.json();
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

export const orderBody = (restaurantId: string) => ({
  restaurant_id: restaurantId,
  items: [{ name: 'Biryani', price: 250.5, quantity: 2 }, { name: 'Raita', price: 40, quantity: 1 }],
  delivery: { lat: 17.25, lng: 78.44 },
});
export const ORDER_TOTAL = 541;

export async function placeOrder(app: FastifyInstance, a: Actors, key: string = randomUUID()) {
  const res = await app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(a.customers[0].token), 'idempotency-key': key }, payload: orderBody(a.restaurants[0].id) });
  return { res, order: res.json() };
}

export function sign(body: string, opts: { t?: number; secret?: string } = {}) {
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', opts.secret ?? 'whsec_aiopen_r2_test').update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export async function sendWebhook(app: FastifyInstance, event: unknown, opts: { t?: number; secret?: string; signature?: string } = {}) {
  const body = JSON.stringify(event);
  return app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', 'x-signature': opts.signature ?? sign(body, opts) }, payload: body });
}

export const paymentEvent = (orderId: string, amount: number, id: string = randomUUID()) =>
  ({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
