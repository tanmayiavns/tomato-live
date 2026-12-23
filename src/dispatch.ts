import type pg from 'pg';
import { db, redis, tx } from './store.js';
import { enqueue, setJobHandler, type Job } from './queue.js';

export const OFFER_TTL_SECONDS = Number(process.env.OFFER_TTL_SECONDS ?? 30);
export const OFFLINE_SECONDS = Number(process.env.OFFLINE_SECONDS ?? 60);
const RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM ?? 5);
// orders still unassigned after this long are left for ops instead of being retried forever
const MAX_WAIT_MINUTES = Number(process.env.ORDER_MAX_WAIT_MINUTES ?? 30);
const COOLDOWN_SECONDS = Number(process.env.REOFFER_COOLDOWN_SECONDS ?? 90);
const MAX_CANDIDATES = 30;

export const GEO_KEY = 'riders:geo';
export const SEEN_KEY = 'riders:lastseen';

// ---------- rider locations (Redis) ----------

/** Remove riders silent for OFFLINE_SECONDS. One Lua script, so a ping cannot slip in halfway. */
const PURGE = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 500)
for _, id in ipairs(stale) do redis.call('ZREM', KEYS[1], id) redis.call('ZREM', KEYS[2], id) end
return #stale`;

export async function purgeOffline(): Promise<number> {
  const cutoff = Date.now() - OFFLINE_SECONDS * 1000;
  return Number(await redis.eval(PURGE, 2, SEEN_KEY, GEO_KEY, cutoff));
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(lat: number, lng: number): Promise<{ id: string; km: number }[]> {
  let raw: [string, string][];
  try {
    raw = (await redis.call('GEOSEARCH', GEO_KEY, 'FROMLONLAT', String(lng), String(lat), 'BYRADIUS', String(RADIUS_KM), 'km',
      'ASC', 'COUNT', String(MAX_CANDIDATES), 'WITHDIST')) as [string, string][];
  } catch {
    raw = (await redis.call('GEORADIUS', GEO_KEY, String(lng), String(lat), String(RADIUS_KM), 'km',
      'WITHDIST', 'ASC', 'COUNT', String(MAX_CANDIDATES))) as [string, string][];
  }
  if (!raw.length) return [];
  const seen = await redis.pipeline(raw.map(([id]) => ['zscore', SEEN_KEY, id])).exec();
  const cutoff = Date.now() - OFFLINE_SECONDS * 1000;
  return raw
    .map(([id, km], i) => ({ id, km: Number(km), seen: Number(seen?.[i]?.[1] ?? 0) }))
    .filter((r) => r.seen >= cutoff);
}

// ---------- dispatch ----------

export type DispatchResult = 'offered' | 'no_rider' | 'skipped';

async function addEvent(c: pg.PoolClient, orderId: string, type: string, actor: string | null) {
  await c.query('INSERT INTO order_events (order_id, type, actor_id) VALUES ($1, $2, $3)', [orderId, type, actor]);
}

/**
 * Give the order to the nearest free rider as a 30 second offer.
 * Safe to run twice at once for the same order, or for many orders at once:
 *  - the order row is locked, so only one offer is created per order
 *  - a rider is reserved with one conditional UPDATE (load < capacity), so capacity cannot be exceeded
 */
async function createOffer(orderId: string, riderIds: string[]) {
  return tx(async (c) => {
    const { rows } = await c.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const o = rows[0];
    if (!o || o.status !== 'READY' || o.rider_id) return 'skipped' as const;
    const pending = await c.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    if (pending.rowCount) return 'skipped' as const;

    for (const riderId of riderIds) {
      const reserved = await c.query('UPDATE riders SET load = load + 1 WHERE user_id = $1 AND load < capacity', [riderId]);
      if (!reserved.rowCount) continue;
      const offer = await c.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second') RETURNING id`,
        [orderId, riderId, OFFER_TTL_SECONDS]);
      await addEvent(c, orderId, 'OFFER_CREATED', riderId);
      return { offerId: offer.rows[0].id as string, riderId };
    }
    return null;
  });
}

export async function dispatchOrder(orderId: string, opts: { attempt?: number; reschedule?: boolean } = {}): Promise<DispatchResult> {
  const { attempt = 0, reschedule = true } = opts;
  const { rows } = await db.query(
    `SELECT o.status, o.rider_id, r.lat, r.lng,
            o.created_at < clock_timestamp() - $2 * interval '1 minute' AS stale,
            EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') AS has_offer
       FROM orders o JOIN restaurants r ON r.user_id = o.restaurant_id WHERE o.id = $1`, [orderId, MAX_WAIT_MINUTES]);
  const o = rows[0];
  if (!o || o.status !== 'READY' || o.rider_id || o.has_offer || o.stale) return 'skipped';

  await purgeOffline();
  const candidates = await nearbyRiders(o.lat, o.lng);

  // do not re-offer to riders who just let this order expire
  const recent = await db.query(
    `SELECT rider_id FROM offers WHERE order_id = $1 AND expires_at > clock_timestamp() - $2 * interval '1 second'`,
    [orderId, COOLDOWN_SECONDS]);
  const skip = new Set(recent.rows.map((r) => r.rider_id as string));
  const ids = candidates.map((c) => c.id).filter((id) => !skip.has(id));

  const result = ids.length ? await createOffer(orderId, ids) : null;
  if (result === 'skipped') return 'skipped';
  if (result) {
    await enqueue({ type: 'expire', offerId: result.offerId }, OFFER_TTL_SECONDS + 1);
    return 'offered';
  }
  if (reschedule) await enqueue({ type: 'dispatch', orderId, attempt: attempt + 1 }, Math.min(15, 2 + attempt * 2));
  return 'no_rider';
}

/** Mark an unanswered offer as expired, free the rider's slot and offer the order to someone else. */
export async function expireOffer(offerId: string): Promise<'expired' | 'noop' | 'early'> {
  const result = await tx(async (c) => {
    const first = await c.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
    if (!first.rows[0]) return { r: 'noop' as const };
    const orderId: string = first.rows[0].order_id;
    await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]); // same lock order as accept
    const { rows } = await c.query(
      'SELECT rider_id, status, expires_at <= clock_timestamp() AS due FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    const f = rows[0];
    if (f.status !== 'PENDING') return { r: 'noop' as const };
    if (!f.due) return { r: 'early' as const };
    await c.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [offerId]);
    await c.query('UPDATE riders SET load = GREATEST(load - 1, 0) WHERE user_id = $1', [f.rider_id]);
    await addEvent(c, orderId, 'OFFER_EXPIRED', f.rider_id);
    return { r: 'expired' as const, orderId };
  });
  if (result.r === 'expired') {
    await enqueue({ type: 'dispatch', orderId: result.orderId });
    await enqueue({ type: 'drain' }); // the freed slot may suit another waiting order
  } else if (result.r === 'early') {
    await enqueue({ type: 'expire', offerId }, 1);
  }
  return result.r;
}

/** Try the oldest waiting orders again. At most one drain runs at a time. */
export async function drain(limit = 15) {
  const got = await redis.set('lock:drain', '1', 'PX', 1500, 'NX');
  if (!got) return;
  const { rows } = await db.query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND o.created_at > clock_timestamp() - $2 * interval '1 minute'
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.created_at LIMIT $1`, [limit, MAX_WAIT_MINUTES]);
  for (const r of rows) await dispatchOrder(r.id, { reschedule: false });
}

/** Safety net, called by an external pinger: fixes anything a lost queue message left behind. */
export async function sweep(opts: { onlyOrders?: string[] } = {}) {
  const purged = await purgeOffline();
  const overdue = await db.query("SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() LIMIT 200");
  for (const r of overdue.rows) await expireOffer(r.id);
  const waiting = await db.query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND o.created_at > clock_timestamp() - $1 * interval '1 minute'
        AND ($2::uuid[] IS NULL OR o.id = ANY($2))
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.created_at LIMIT 100`, [MAX_WAIT_MINUTES, opts.onlyOrders ?? null]);
  for (const r of waiting.rows) await dispatchOrder(r.id, { reschedule: false });
  return { offline_removed: purged, offers_expired: overdue.rowCount ?? 0, orders_retried: waiting.rowCount ?? 0 };
}

export async function handleJob(job: Job): Promise<void> {
  if (job.type === 'dispatch') await dispatchOrder(job.orderId, { attempt: job.attempt });
  else if (job.type === 'expire') await expireOffer(job.offerId);
  else if (job.type === 'drain') await drain();
}
setJobHandler(handleJob);
