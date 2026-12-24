import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { requireRole, type Role } from './auth.js';
import { AppError } from './errors.js';
import { publishOrderEvent, unmarkCarrying } from './events.js';
import { enqueue } from './queue.js';
import { db, tx } from './store.js';

type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
const STATUSES: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

// Who may request each status, and from which current statuses.
const FORWARD: Record<string, { role: Role; from: Status }> = {
  ACCEPTED: { role: 'restaurant', from: 'PLACED' },
  READY: { role: 'restaurant', from: 'ACCEPTED' },
  PICKED_UP: { role: 'rider', from: 'READY' },
  DELIVERED: { role: 'rider', from: 'PICKED_UP' },
};
const CANCEL_FROM: Record<string, Status[]> = {
  customer: ['PLACED'],
  restaurant: ['PLACED', 'ACCEPTED', 'READY'],
  admin: ['PLACED', 'ACCEPTED', 'READY'],
};

export function orderJson(o: any) {
  return {
    id: o.id,
    status: o.status,
    payment_status: o.payment_status,
    total: Number(o.total),
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    delivery: { lat: o.drop_lat, lng: o.drop_lng },
    created_at: o.created_at,
  };
}

function canonical(v: any): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

function pickCoords(b: any): { lat: number; lng: number } | null {
  const candidates = [b.delivery, b.delivery_location, b.drop, b.location, b.address, b];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const lat = c.lat ?? c.latitude ?? c.delivery_lat ?? c.drop_lat;
    const lng = c.lng ?? c.lon ?? c.longitude ?? c.delivery_lng ?? c.drop_lng;
    if (typeof lat === 'number' && typeof lng === 'number' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
  }
  return null;
}

async function addEvent(c: pg.PoolClient, orderId: string, type: string, actor: string | null) {
  await c.query('INSERT INTO order_events (order_id, type, actor_id) VALUES ($1, $2, $3)', [orderId, type, actor]);
}

async function releaseRiderSlot(c: pg.PoolClient, riderId: string) {
  await c.query('UPDATE riders SET load = GREATEST(load - 1, 0) WHERE user_id = $1', [riderId]);
}

const uuidParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const secured = [{ bearer: [] }];

export async function orderRoutes(app: FastifyInstance) {
  // ---------- create ----------
  app.post<{ Body: any }>('/api/orders', {
    preHandler: requireRole('customer'),
    schema: {
      tags: ['orders'], security: secured,
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 } } },
      body: { type: 'object', required: ['restaurant_id', 'items'], properties: {
        restaurant_id: { type: 'string', format: 'uuid' },
        total: { type: 'number', minimum: 0 },
        items: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', properties: {
          name: { type: 'string', maxLength: 200 },
          price: { type: 'number', minimum: 0 },
          quantity: { type: 'integer', minimum: 1, maximum: 50 },
        } } },
      } },
    },
  }, async (req, reply) => {
    const userId = req.user.sub;
    const body = req.body as any;
    const key = req.headers['idempotency-key'] as string | undefined;

    const items = body.items.map((i: any) => ({ ...i, quantity: i.quantity ?? 1 }));
    const priced = items.every((i: any) => typeof i.price === 'number');
    let cents: number;
    if (priced) cents = items.reduce((s: number, i: any) => s + Math.round(i.price * 100) * i.quantity, 0);
    else if (typeof body.total === 'number') cents = Math.round(body.total * 100);
    else throw new AppError(400, 'VALIDATION_ERROR', 'Give a price for every item, or a total');

    const { rows: rest } = await db.query('SELECT 1 FROM restaurants WHERE user_id = $1', [body.restaurant_id]);
    if (!rest.length) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant does not exist');

    let drop = pickCoords(body);
    if (!drop) {
      const { rows } = await db.query('SELECT lat, lng FROM users WHERE id = $1', [userId]);
      if (rows[0]?.lat != null) drop = { lat: rows[0].lat, lng: rows[0].lng };
    }
    if (!drop) throw new AppError(400, 'VALIDATION_ERROR', 'A delivery location (lat, lng) is required');

    const hash = createHash('sha256').update(canonical(body)).digest('hex');

    const result = await tx(async (c) => {
      if (key) {
        const ins = await c.query(
          'INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [userId, key, hash]);
        if (!ins.rowCount) {
          // another request holds this key; the insert above waited until it finished
          const { rows } = await c.query('SELECT request_hash, response FROM idempotency_keys WHERE customer_id = $1 AND key = $2', [userId, key]);
          if (rows[0].request_hash !== hash)
            throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request body');
          return { orderId: rows[0].response.order_id as string, replay: true };
        }
      }
      const { rows } = await c.query(
        `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [userId, body.restaurant_id, JSON.stringify(items), cents / 100, drop!.lat, drop!.lng]);
      const orderId: string = rows[0].id;
      await addEvent(c, orderId, 'ORDER_PLACED', userId);
      if (key) await c.query('UPDATE idempotency_keys SET response = $3 WHERE customer_id = $1 AND key = $2', [userId, key, JSON.stringify({ order_id: orderId })]);
      return { orderId, replay: false };
    });

    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [result.orderId]);
    if (result.replay) reply.header('Idempotent-Replayed', 'true');
    return reply.code(201).send(orderJson(rows[0]));
  });

  // ---------- read ----------
  app.get<{ Params: { id: string } }>('/api/orders/:id', {
    preHandler: requireRole('customer', 'restaurant', 'rider', 'admin'),
    schema: { tags: ['orders'], security: secured, params: uuidParam },
  }, async (req) => {
    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const o = rows[0];
    if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const uid = req.user.sub;
    if (req.user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(uid))
      throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
    return orderJson(o);
  });

  // ---------- status ----------
  app.post<{ Params: { id: string }; Body: { status: Status } }>('/api/orders/:id/status', {
    preHandler: requireRole('customer', 'restaurant', 'rider', 'admin'),
    schema: {
      tags: ['orders'], security: secured, params: uuidParam,
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: STATUSES.filter((s) => s !== 'PLACED') } } },
    },
  }, async (req) => {
    const { sub: uid, role } = req.user;
    const to = req.body.status;

    const order = await tx(async (c) => {
      const { rows } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
      const o = rows[0];
      if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      // 1. may this role ask for this status, and is the order theirs?
      if (to === 'CANCELLED') {
        if (!CANCEL_FROM[role]) throw new AppError(403, 'FORBIDDEN', 'Your role cannot cancel orders');
        if (role === 'customer' && o.customer_id !== uid) throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
        if (role === 'restaurant' && o.restaurant_id !== uid) throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
      } else {
        const rule = FORWARD[to];
        if (role !== rule.role) throw new AppError(403, 'FORBIDDEN', `Only a ${rule.role} can set ${to}`);
        if (role === 'restaurant' && o.restaurant_id !== uid) throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
        if (role === 'rider' && !o.rider_id) throw new AppError(409, 'NO_RIDER_ASSIGNED', 'No rider has been assigned to this order yet');
        if (role === 'rider' && o.rider_id !== uid) throw new AppError(403, 'FORBIDDEN', 'You are not the assigned rider');
      }

      if (to === 'CANCELLED' && role === 'customer' && ['ACCEPTED', 'READY'].includes(o.status))
        throw new AppError(403, 'CANCEL_NOT_ALLOWED', 'Customers can only cancel before the restaurant accepts; contact the restaurant');

      // 2. is the move legal from the current status?
      const legalFrom = to === 'CANCELLED' ? CANCEL_FROM[role] : [FORWARD[to].from];
      if (!legalFrom.includes(o.status))
        throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move an order from ${o.status} to ${to}`);

      // 3. extra conditions
      if (to === 'ACCEPTED' && o.payment_status !== 'SUCCEEDED')
        throw new AppError(409, 'PAYMENT_REQUIRED', 'The order cannot be accepted before payment succeeds');

      await c.query('UPDATE orders SET status = $2 WHERE id = $1', [o.id, to]);
      await addEvent(c, o.id, `STATUS_${to}`, uid);

      if (to === 'CANCELLED') {
        // void open offers and free the rider's slot
        const offers = await c.query("UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id", [o.id]);
        for (const off of offers.rows) await releaseRiderSlot(c, off.rider_id);
        if (o.rider_id) await releaseRiderSlot(c, o.rider_id);
      }
      if (to === 'DELIVERED') await releaseRiderSlot(c, o.rider_id);
      return { ...o, status: to };
    });
    // after the commit: hand over to the queue (a failed send is repaired by /api/internal/sweep)
    try {
      if (to === 'READY') await enqueue({ type: 'dispatch', orderId: order.id });
      if (to === 'CANCELLED' || to === 'DELIVERED') await enqueue({ type: 'drain' });
    } catch (err) {
      req.log.error(err, 'could not enqueue follow-up job');
    }
    try {
      if ((to === 'CANCELLED' || to === 'DELIVERED') && order.rider_id) await unmarkCarrying(order.rider_id, order.id);
      await publishOrderEvent(order.id, { type: 'status', status: to, rider_id: order.rider_id });
    } catch (err) {
      req.log.error(err, 'could not publish order event');
    }
    return orderJson(order);
  });
}
