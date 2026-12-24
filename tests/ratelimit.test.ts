import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, redis } from '../src/store.js';
import { auth, makeActors, makeApp, paymentEvent, randomNear, sendWebhook } from './helpers.js';

let app: FastifyInstance;
const saved = { ...process.env };
beforeAll(async () => {
  app = await makeApp();
  process.env.RATE_LIMIT = 'on';
  process.env.RATE_LIMIT_AUTH = '3';
  process.env.RATE_LIMIT_GENERAL = '5';
});
afterAll(async () => { Object.assign(process.env, saved); await app.close(); await db.end(); redis.disconnect(); });

const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
const login = (remoteAddress: string) => app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { email: 'nobody@example.com', password: 'wrongpass1' } });

describe('rate limiting', () => {
  it('limits password guessing per address, with a standard error and Retry-After', async () => {
    const mine = ip();
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await login(mine)).statusCode);
    expect(codes).toEqual([401, 401, 401, 429, 429]);
    const blocked = await login(mine);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers['x-ratelimit-limit']).toBe('3');
    expect((await login(ip())).statusCode).toBe(401); // someone else is not affected
  });

  it('limits each signed-in person separately', async () => {
    const a = await makeActors(app, 0, 0, 2, randomNear());
    const get = (token: string) => app.inject({ method: 'GET', url: '/api/orders/00000000-0000-4000-8000-000000000000', headers: auth(token) });
    const first = [];
    for (let i = 0; i < 7; i++) first.push((await get(a.customers[0].token)).statusCode);
    expect(first).toEqual([404, 404, 404, 404, 404, 429, 429]);
    expect((await get(a.customers[1].token)).statusCode).toBe(404);
  });

  it('never limits health checks, test setup or the payment webhook', async () => {
    const mine = ip();
    for (let i = 0; i < 12; i++) expect((await app.inject({ method: 'GET', url: '/health', remoteAddress: mine })).statusCode).toBe(200);
    for (let i = 0; i < 12; i++) expect((await sendWebhook(app, paymentEvent('00000000-0000-4000-8000-000000000000', 1), { signature: 't=1,v1=bad' })).statusCode).toBe(401);
    for (let i = 0; i < 7; i++) expect((await app.inject({ method: 'POST', url: '/api/eval/actors', remoteAddress: mine, payload: { customers: 1, near: { lat: 1, lng: 1 } } })).statusCode).toBe(200);
  });
});
