import type { FastifyInstance } from 'fastify';
import { requireRole } from './auth.js';
import { OFFLINE_SECONDS, SEEN_KEY } from './dispatch.js';
import { db, redis } from './store.js';

// How long each stage may take before we call it a delay (minutes). Override with env vars.
const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
export const LIMITS = {
  SLA: num('DELIVERY_SLA_MINUTES', 45),
  PAYMENT: num('PAYMENT_WAIT_MINUTES', 5),
  ACCEPT: num('ACCEPT_WAIT_MINUTES', 5),
  PREP: num('PREP_MAX_MINUTES', 20),
  RIDER_SEARCH: num('RIDER_SEARCH_MINUTES', 3),
  PICKUP: num('PICKUP_WAIT_MINUTES', 10),
  TRANSIT: num('TRANSIT_MAX_MINUTES', 30),
};

export const REASONS = {
  ON_TIME: 'The order is progressing normally.',
  AWAITING_PAYMENT: 'The payment has not been confirmed yet.',
  RESTAURANT_NOT_ACCEPTING: 'The restaurant has not accepted the order yet.',
  KITCHEN_SLOW: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'No rider is available near the restaurant right now.',
  OFFERS_NOT_ACCEPTED: 'Nearby riders were asked but have not accepted the order yet.',
  RIDER_OFFLINE: 'The assigned rider has stopped sending their location.',
  RIDER_SLOW_TO_RESTAURANT: 'The assigned rider is taking longer than expected to reach the restaurant.',
  SLOW_DELIVERY: 'The delivery is taking longer than usual.',
  OVER_SLA: 'The order has taken longer overall than our usual delivery time.',
  DELIVERED: 'The order has been delivered.',
  CANCELLED: 'The order was cancelled.',
} as const;
export type DelayCode = keyof typeof REASONS;

export interface DelayAnalysis {
  order_id: string;
  status: string;
  late: boolean;
  reason_code: DelayCode;
  reason: string;
  minutes_since_placed: number;
  minutes_in_stage: number;
  evidence: string[];
  timeline: { event: string; minutes_ago: number }[];
}

/** Decide why an order is (or is not) late, using only recorded events and the rider's last ping. */
export async function analyzeOrder(orderId: string, now = Date.now()): Promise<DelayAnalysis | null> {
  const [ord, evs, offers] = await Promise.all([
    db.query('SELECT status, payment_status, rider_id, created_at FROM orders WHERE id = $1', [orderId]),
    db.query('SELECT type, created_at FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]),
    db.query('SELECT status, count(*)::int AS n FROM offers WHERE order_id = $1 GROUP BY status', [orderId]),
  ]);
  const o = ord.rows[0];
  if (!o) return null;

  const mins = (d: Date | null | undefined) => (d ? Math.round(((now - d.getTime()) / 60000) * 10) / 10 : 0);
  const lastAt = (type: string): Date | null => {
    const hit = [...evs.rows].reverse().find((e) => e.type === type);
    return hit ? hit.created_at : null;
  };
  const evidence: string[] = [];
  const placedMin = mins(o.created_at);
  const count = (status: string) => offers.rows.find((r) => r.status === status)?.n ?? 0;

  let code: DelayCode = 'ON_TIME';
  let stageStart: Date = o.created_at;

  switch (o.status as string) {
    case 'DELIVERED': code = 'DELIVERED'; stageStart = lastAt('STATUS_DELIVERED') ?? o.created_at; break;
    case 'CANCELLED': code = 'CANCELLED'; stageStart = lastAt('STATUS_CANCELLED') ?? o.created_at; break;
    case 'PLACED':
      if (o.payment_status !== 'SUCCEEDED') {
        stageStart = o.created_at;
        if (mins(stageStart) > LIMITS.PAYMENT) { code = 'AWAITING_PAYMENT'; evidence.push(`No successful payment ${mins(stageStart)} min after the order was placed`); }
      } else {
        stageStart = lastAt('PAYMENT_SUCCEEDED') ?? o.created_at;
        if (mins(stageStart) > LIMITS.ACCEPT) { code = 'RESTAURANT_NOT_ACCEPTING'; evidence.push(`Paid ${mins(stageStart)} min ago and still not accepted`); }
      }
      break;
    case 'ACCEPTED':
      stageStart = lastAt('STATUS_ACCEPTED') ?? o.created_at;
      if (mins(stageStart) > LIMITS.PREP) { code = 'KITCHEN_SLOW'; evidence.push(`Accepted ${mins(stageStart)} min ago and not marked ready (usual limit ${LIMITS.PREP} min)`); }
      break;
    case 'READY':
      if (o.rider_id) {
        stageStart = lastAt('ORDER_ASSIGNED') ?? lastAt('STATUS_READY') ?? o.created_at;
        const seen = Number(await redis.zscore(SEEN_KEY, o.rider_id));
        if (!seen || now - seen > OFFLINE_SECONDS * 1000) {
          code = 'RIDER_OFFLINE'; evidence.push(seen ? `Rider last sent a location ${Math.round((now - seen) / 1000)} s ago` : 'Rider has no recent location');
        } else if (mins(stageStart) > LIMITS.PICKUP) {
          code = 'RIDER_SLOW_TO_RESTAURANT'; evidence.push(`Rider accepted ${mins(stageStart)} min ago and has not picked up`);
        }
      } else {
        stageStart = lastAt('STATUS_READY') ?? o.created_at;
        if (mins(stageStart) > LIMITS.RIDER_SEARCH) {
          if (count('EXPIRED') > 0) { code = 'OFFERS_NOT_ACCEPTED'; evidence.push(`${count('EXPIRED')} offer(s) expired without an answer`); }
          else { code = 'NO_RIDER_AVAILABLE'; evidence.push(`Ready for ${mins(stageStart)} min and no rider has been found`); }
        }
      }
      break;
    case 'PICKED_UP':
      stageStart = lastAt('STATUS_PICKED_UP') ?? o.created_at;
      if (mins(stageStart) > LIMITS.TRANSIT) { code = 'SLOW_DELIVERY'; evidence.push(`On the way for ${mins(stageStart)} min (usual limit ${LIMITS.TRANSIT} min)`); }
      break;
  }

  if (code === 'ON_TIME' && o.status !== 'DELIVERED' && o.status !== 'CANCELLED' && placedMin > LIMITS.SLA) {
    code = 'OVER_SLA'; evidence.push(`Placed ${placedMin} min ago; usual delivery time is ${LIMITS.SLA} min`);
  }
  const finished = code === 'DELIVERED' || code === 'CANCELLED';
  const late = finished ? false : code !== 'ON_TIME';
  return {
    order_id: orderId, status: o.status, late, reason_code: code, reason: REASONS[code],
    minutes_since_placed: placedMin, minutes_in_stage: mins(stageStart), evidence,
    timeline: evs.rows.map((e) => ({ event: e.type, minutes_ago: mins(e.created_at) })),
  };
}

export async function delayRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { limit?: number } }>('/api/ops/delays', {
    preHandler: requireRole('admin'),
    schema: {
      tags: ['ops'], security: [{ bearer: [] }],
      description: 'Every active order with its classified delay reason, plus a count per reason, for the ops team.',
      querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } } },
    },
  }, async (req) => {
    const { rows } = await db.query(
      "SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT $1", [req.query.limit ?? 50]);
    const orders: DelayAnalysis[] = [];
    for (let i = 0; i < rows.length; i += 10) {
      const batch = await Promise.all(rows.slice(i, i + 10).map((r) => analyzeOrder(r.id)));
      orders.push(...(batch.filter(Boolean) as DelayAnalysis[]));
    }
    const summary: Record<string, number> = {};
    for (const a of orders) summary[a.reason_code] = (summary[a.reason_code] ?? 0) + 1;
    return { generated_at: new Date().toISOString(), active_orders: orders.length, late_orders: orders.filter((a) => a.late).length, summary, orders };
  });
}
