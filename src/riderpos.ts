import { GEO_KEY, SEEN_KEY } from './dispatch.js';
import type { Point } from './geo.js';
import { redis } from './store.js';

/** A rider's last known position and the time of their last ping. */
export async function riderPoint(riderId: string): Promise<(Point & { ts: number }) | null> {
  const res = await redis.pipeline().geopos(GEO_KEY, riderId).zscore(SEEN_KEY, riderId).exec();
  const pos = (res?.[0]?.[1] as ([string, string] | null)[] | undefined)?.[0];
  if (!pos) return null;
  return { lat: Number(pos[1]), lng: Number(pos[0]), ts: Number(res?.[1]?.[1] ?? Date.now()) };
}
