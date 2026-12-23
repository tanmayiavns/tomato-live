import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from './config.js';
import { AppError } from './errors.js';
import { tx } from './store.js';

const TOLERANCE_SECONDS = 300;

function verifySignature(raw: string | undefined, header: unknown) {
  const bad = (msg: string) => new AppError(401, 'INVALID_SIGNATURE', msg);
  if (typeof header !== 'string' || raw === undefined) throw bad('Missing signature');
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const candidates = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!t || !/^\d+$/.test(t) || !candidates.length) throw bad('Malformed signature');
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) throw bad('Signature timestamp is too old or too new');

  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.${raw}`).digest();
  const ok = candidates.some((v) => /^[0-9a-f]{64}$/i.test(v) && timingSafeEqual(Buffer.from(v, 'hex'), expected));
  if (!ok) throw bad('Signature does not match');
}

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    schema: { tags: ['payments'], description: 'Signed by the payment provider: X-Signature: t=<unix>,v1=<hmac sha256 of "<t>.<raw body>">' },
  }, async (req) => {
    verifySignature(req.rawBody, req.headers['x-signature']);

    const evt = req.body as any;
    const orderId = evt?.data?.order_id;
    const amount = evt?.data?.amount;
    if (typeof evt?.id !== 'string' || !evt.id || typeof evt.type !== 'string' || typeof orderId !== 'string'
      || !/^[0-9a-f-]{36}$/i.test(orderId) || typeof amount !== 'number')
      throw new AppError(400, 'VALIDATION_ERROR', 'Expected {id, type, data: {order_id, amount}}');
    if (evt.type !== 'payment.succeeded') return { received: true, ignored: true };

    return tx(async (c) => {
      // the event id is the idempotency key: a second delivery waits here, then finds it taken
      const first = await c.query('INSERT INTO webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [evt.id]);
      if (!first.rowCount) return { received: true, duplicate: true };

      const { rows } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const o = rows[0];
      if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'); // rolls back the event record too
      if (Math.abs(Number(o.total) - amount) > 0.005)
        throw new AppError(400, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
      if (o.payment_status === 'SUCCEEDED') return { received: true, already_paid: true };

      await c.query("UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = $1", [orderId]);
      await c.query("INSERT INTO order_events (order_id, type) VALUES ($1, 'PAYMENT_SUCCEEDED')", [orderId]);
      return { received: true, processed: true };
    });
  });
}
