import type { FastifyInstance } from 'fastify';
import { requireRole } from './auth.js';
import { AppError } from './errors.js';
import { computeEtaSeconds, type Point } from './eta.js';
import { subscribeOrder } from './events.js';
import { riderPoint } from './riderpos.js';
import { db } from './store.js';

const MAX_SECONDS = Number(process.env.SSE_MAX_SECONDS ?? 280); // stay under the 300 s function limit, then ask the client to reconnect
const HEARTBEAT_MS = 15_000;

export async function trackingRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>('/api/orders/:id/track', {
    preHandler: async (req) => {
      // browsers' EventSource cannot set headers, so a ?token= is accepted too
      if (!req.headers.authorization && req.query.token) req.headers.authorization = `Bearer ${req.query.token}`;
      await requireRole('customer', 'restaurant', 'rider', 'admin')(req);
    },
    schema: {
      tags: ['tracking'], security: [{ bearer: [] }],
      description: 'Server-sent events. Every message is `data: <json>` with a `type`: snapshot, status, rider_assigned, location, eta, reconnect. Send the JWT as a Bearer header or ?token=.',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    const { rows } = await db.query(
      `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng,
              (SELECT created_at FROM order_events WHERE order_id = o.id AND type = 'STATUS_ACCEPTED' ORDER BY id DESC LIMIT 1) AS accepted_at
         FROM orders o JOIN restaurants r ON r.user_id = o.restaurant_id WHERE o.id = $1`, [req.params.id]);
    const o = rows[0];
    if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const uid = req.user.sub;
    if (req.user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(uid))
      throw new AppError(403, 'FORBIDDEN', 'This order is not yours');

    const state = {
      status: o.status as string,
      riderId: (o.rider_id as string | null),
      rider: null as (Point & { ts: number }) | null,
      restaurant: { lat: o.r_lat, lng: o.r_lng } as Point,
      drop: { lat: o.drop_lat, lng: o.drop_lng } as Point,
      acceptedAt: o.accepted_at as Date | null,
    };
    const eta = () => {
      const seconds = computeEtaSeconds({
        status: state.status, rider: state.rider, riderAssigned: !!state.riderId,
        restaurant: state.restaurant, drop: state.drop, acceptedAt: state.acceptedAt,
      });
      return { eta_seconds: seconds, eta_at: seconds === null ? null : new Date(Date.now() + seconds * 1000).toISOString() };
    };

    // take over the response: we stream it ourselves
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    res.write('retry: 2000\n\n');

    let closed = false;
    const send = (evt: Record<string, unknown>) => { if (!closed) res.write(`data: ${JSON.stringify({ ...evt, order_id: o.id })}\n\n`); };
    const timers: NodeJS.Timeout[] = [];
    let unsubscribe: (() => Promise<void>) | null = null;
    const finish = () => {
      if (closed) return;
      closed = true;
      timers.forEach(clearTimeout);
      timers.forEach(clearInterval);
      unsubscribe?.().catch(() => {});
      res.end();
    };
    req.raw.on('close', finish);

    // subscribe first and hold events back until the snapshot is out, so nothing is missed in between
    let ready = false;
    const held: any[] = [];
    const handle = (evt: any) => {
      if (evt.type === 'status') {
        state.status = evt.status;
        send({ type: 'status', status: evt.status, rider_id: state.riderId, ...eta() });
        if (evt.status === 'DELIVERED' || evt.status === 'CANCELLED') setTimeout(finish, 200);
      } else if (evt.type === 'rider_assigned') {
        state.riderId = evt.rider_id;
        riderPoint(evt.rider_id).then((p) => { state.rider = p; send({ type: 'rider_assigned', rider_id: evt.rider_id, ...eta() }); });
      } else if (evt.type === 'location' && evt.rider_id === state.riderId) {
        state.rider = { lat: evt.lat, lng: evt.lng, ts: evt.ts };
        send({ type: 'location', rider_id: evt.rider_id, lat: evt.lat, lng: evt.lng, ts: evt.ts, ...eta() });
        send({ type: 'eta', ...eta() });
      }
    };
    unsubscribe = await subscribeOrder(o.id, (evt) => (ready ? handle(evt) : held.push(evt)));
    if (closed) { unsubscribe().catch(() => {}); return; }

    if (state.riderId) state.rider = await riderPoint(state.riderId);
    send({
      type: 'snapshot',
      order: { id: o.id, status: state.status, payment_status: o.payment_status, total: Number(o.total), rider_id: state.riderId },
      rider: state.rider && state.riderId ? { id: state.riderId, lat: state.rider.lat, lng: state.rider.lng, updated_at: new Date(state.rider.ts).toISOString() } : null,
      ...eta(),
      server_time: new Date().toISOString(),
    });
    ready = true;
    held.splice(0).forEach(handle);

    if (state.status === 'DELIVERED' || state.status === 'CANCELLED') { setTimeout(finish, 200); return; }
    timers.push(setInterval(() => { if (!closed) res.write(': ping\n\n'); }, HEARTBEAT_MS));
    timers.push(setTimeout(() => { send({ type: 'reconnect' }); finish(); }, MAX_SECONDS * 1000));
  });
}
