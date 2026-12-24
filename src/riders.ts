import type { FastifyInstance } from 'fastify';
import { requireRole } from './auth.js';
import { GEO_KEY, SEEN_KEY, sweep } from './dispatch.js';
import { AppError } from './errors.js';
import { orderJson } from './orders.js';
import { markCarrying, publishOrderEvent, riderOrdersKey } from './events.js';
import { enqueue } from './queue.js';
import { db, redis, tx } from './store.js';

const secured = [{ bearer: [] }];
const uuid = { type: 'string', format: 'uuid' };

export async function riderRoutes(app: FastifyInstance) {
  // ---------- location pings: Redis only, no database write ----------
  app.post<{ Params: { id: string }; Body: { lat: number; lng: number } }>('/api/riders/:id/location', {
    preHandler: requireRole('rider'),
    schema: {
      tags: ['riders'], security: secured,
      params: { type: 'object', required: ['id'], properties: { id: uuid } },
      body: { type: 'object', required: ['lat', 'lng'], properties: {
        lat: { type: 'number', minimum: -85, maximum: 85 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
    },
  }, async (req) => {
    if (req.params.id !== req.user.sub) throw new AppError(403, 'FORBIDDEN', 'You can only update your own location');
    const { lat, lng } = req.body;
    const ts = Date.now();
    const res = await redis.pipeline()
      .geoadd(GEO_KEY, lng, lat, req.params.id)
      .zadd(SEEN_KEY, ts, req.params.id)
      .smembers(riderOrdersKey(req.params.id)) // orders this rider is carrying: their customers are watching
      .exec();
    const failed = res?.find(([err]) => err);
    if (failed) throw failed[0];
    const carrying = (res?.[2]?.[1] as string[] | undefined) ?? [];
    if (carrying.length) {
      const msg = { type: 'location', rider_id: req.params.id, lat, lng, ts };
      await Promise.all(carrying.map((orderId) => publishOrderEvent(orderId, msg))).catch((e) => req.log.error(e));
    }
    return { ok: true, ts };
  });

  // ---------- offers ----------
  app.get<{ Params: { id: string } }>('/api/riders/:id/offers', {
    preHandler: requireRole('rider', 'admin'),
    schema: { tags: ['riders'], security: secured, params: { type: 'object', required: ['id'], properties: { id: uuid } } },
  }, async (req) => {
    if (req.user.role === 'rider' && req.params.id !== req.user.sub) throw new AppError(403, 'FORBIDDEN', 'These offers are not yours');
    const { rows } = await db.query(
      `SELECT f.id AS offer_id, f.order_id, f.expires_at, r.lat AS pickup_lat, r.lng AS pickup_lng, o.drop_lat, o.drop_lng
         FROM offers f JOIN orders o ON o.id = f.order_id JOIN restaurants r ON r.user_id = o.restaurant_id
        WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()
        ORDER BY f.expires_at`, [req.params.id]);
    return { offers: rows.map((r) => ({
      offer_id: r.offer_id, order_id: r.order_id, expires_at: r.expires_at,
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, dropoff: { lat: r.drop_lat, lng: r.drop_lng },
    })) };
  });

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/accept', {
    preHandler: requireRole('rider'),
    schema: { tags: ['riders'], security: secured,
      params: { type: 'object', required: ['id', 'offerId'], properties: { id: uuid, offerId: uuid } } },
  }, async (req) => {
    const riderId = req.user.sub;
    if (req.params.id !== riderId) throw new AppError(403, 'FORBIDDEN', 'You can only accept your own offers');

    const first = await db.query('SELECT order_id, rider_id FROM offers WHERE id = $1', [req.params.offerId]);
    if (!first.rows[0]) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    if (first.rows[0].rider_id !== riderId) throw new AppError(403, 'FORBIDDEN', 'This offer was made to another rider');
    const orderId: string = first.rows[0].order_id;

    const out = await tx(async (c) => {
      // lock the order first (every path does), then the offer: accept and expiry cannot both win
      const ord = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const { rows } = await c.query(
        'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE', [req.params.offerId]);
      const f = rows[0];
      const order = ord.rows[0];

      if (f.status === 'ACCEPTED') return { kind: 'ok' as const, order }; // repeat of a successful accept
      if (f.status === 'CANCELLED') return { kind: 'unavailable' as const };
      if (f.status === 'EXPIRED') return { kind: 'expired' as const, requeue: false };
      if (f.late) { // the 30 seconds are over but the expiry job has not run yet: expire it here
        await c.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [req.params.offerId]);
        await c.query('UPDATE riders SET load = GREATEST(load - 1, 0) WHERE user_id = $1', [riderId]);
        await c.query("INSERT INTO order_events (order_id, type, actor_id) VALUES ($1, 'OFFER_EXPIRED', $2)", [orderId, riderId]);
        return { kind: 'expired' as const, requeue: true };
      }
      if (order.status !== 'READY' || order.rider_id) return { kind: 'unavailable' as const };

      await c.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [req.params.offerId]);
      await c.query('UPDATE orders SET rider_id = $2 WHERE id = $1', [orderId, riderId]);
      await c.query("INSERT INTO order_events (order_id, type, actor_id) VALUES ($1, 'ORDER_ASSIGNED', $2)", [orderId, riderId]);
      return { kind: 'ok' as const, order: { ...order, rider_id: riderId } };
    });

    if (out.kind === 'expired') {
      if (out.requeue) await enqueue({ type: 'dispatch', orderId }).catch((e) => req.log.error(e));
      throw new AppError(409, 'OFFER_EXPIRED', 'This offer expired and the order was offered to another rider');
    }
    if (out.kind === 'unavailable') throw new AppError(409, 'OFFER_NOT_AVAILABLE', 'This order is no longer available');
    try {
      await markCarrying(riderId, orderId);
      await publishOrderEvent(orderId, { type: 'rider_assigned', rider_id: riderId });
    } catch (err) {
      req.log.error(err, 'could not publish assignment');
    }
    return { offer_id: req.params.offerId, order_id: orderId, status: 'ACCEPTED', order: orderJson(out.order) };
  });

  // ---------- ops: safety net ----------
  const sweepHandler = async (req: any) => {
    const bearer = req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
    const header = req.headers['x-cron-secret'] === process.env.CRON_SECRET;
    if (process.env.CRON_SECRET && (bearer || header)) return sweep();
    await requireRole('admin')(req);
    return sweep();
  };
  app.post('/api/internal/sweep', { schema: { tags: ['ops'], description: 'Re-runs anything a lost queue message left behind. Needs the admin token or the CRON_SECRET.' } }, sweepHandler);
  app.get('/api/internal/sweep', { schema: { hide: true } }, sweepHandler);
}
