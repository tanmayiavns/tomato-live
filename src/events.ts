import { Redis } from 'ioredis';
import { config } from './config.js';
import { redis } from './store.js';

// Order events travel over Redis pub/sub, so any server instance can serve any customer's stream.
export const orderChannel = (orderId: string) => `order:${orderId}`;
export const riderOrdersKey = (riderId: string) => `rider:${riderId}:orders`; // orders a rider is carrying

export const publishOrderEvent = (orderId: string, evt: Record<string, unknown>) =>
  redis.publish(orderChannel(orderId), JSON.stringify({ ...evt, order_id: orderId }));

export async function markCarrying(riderId: string, orderId: string) {
  await redis.pipeline().sadd(riderOrdersKey(riderId), orderId).expire(riderOrdersKey(riderId), 6 * 3600).exec();
}
export const unmarkCarrying = (riderId: string, orderId: string) => redis.srem(riderOrdersKey(riderId), orderId);

type Listener = (evt: any) => void;
const listeners = new Map<string, Set<Listener>>();
let sub: Redis | null = null;

function subscriber(): Redis {
  if (!sub) {
    sub = new Redis(config.redisUrl, { maxRetriesPerRequest: null, keepAlive: 10000, retryStrategy: (n) => Math.min(n * 200, 2000) });
    sub.on('error', (err) => console.error('redis subscriber error:', err.message));
    sub.on('message', (channel, message) => {
      let evt: unknown;
      try { evt = JSON.parse(message); } catch { return; }
      listeners.get(channel)?.forEach((l) => l(evt));
    });
  }
  return sub;
}

/** Listen to one order's events. Resolves once the subscription is active. Returns an unsubscribe function. */
export async function subscribeOrder(orderId: string, fn: Listener): Promise<() => Promise<void>> {
  const channel = orderChannel(orderId);
  let set = listeners.get(channel);
  if (!set) { set = new Set(); listeners.set(channel, set); await subscriber().subscribe(channel); }
  set.add(fn);
  return async () => {
    const s = listeners.get(channel);
    if (!s) return;
    s.delete(fn);
    if (!s.size) { listeners.delete(channel); await subscriber().unsubscribe(channel).catch(() => {}); }
  };
}

export async function closeEvents() {
  if (sub) { sub.disconnect(); sub = null; }
  listeners.clear();
}
