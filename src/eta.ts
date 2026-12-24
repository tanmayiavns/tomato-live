import { haversineKm, type Point } from './geo.js';
export type { Point };

// Straight-line distance x ROAD_FACTOR, divided by an average city speed.
export const SPEED_KMH = Number(process.env.RIDER_SPEED_KMH ?? 20);
const ROAD_FACTOR = 1.3;
const PREP_SECONDS = Number(process.env.PREP_SECONDS ?? 900);  // kitchen time after the restaurant accepts
const ASSIGN_BUFFER = 120;  // finding a rider
const PICKUP_BUFFER = 120;  // handing over the food

export const travelSeconds = (a: Point, b: Point) => Math.round(((haversineKm(a, b) * ROAD_FACTOR) / SPEED_KMH) * 3600);

export interface EtaInput {
  status: string;
  rider: Point | null;          // live rider position, if a rider is assigned and has pinged
  riderAssigned: boolean;
  restaurant: Point;
  drop: Point;
  acceptedAt?: Date | null;
  now?: number;
}

/** Seconds until delivery. null for cancelled orders. */
export function computeEtaSeconds(i: EtaInput): number | null {
  const now = i.now ?? Date.now();
  const leg = travelSeconds(i.restaurant, i.drop);
  switch (i.status) {
    case 'DELIVERED': return 0;
    case 'CANCELLED': return null;
    case 'PICKED_UP': return travelSeconds(i.rider ?? i.restaurant, i.drop);
    case 'READY':
      if (i.riderAssigned) return (i.rider ? travelSeconds(i.rider, i.restaurant) : 300) + PICKUP_BUFFER + leg;
      return ASSIGN_BUFFER + PICKUP_BUFFER + leg;
    case 'ACCEPTED': {
      const waited = i.acceptedAt ? (now - i.acceptedAt.getTime()) / 1000 : 0;
      return Math.round(Math.max(0, PREP_SECONDS - waited)) + ASSIGN_BUFFER + PICKUP_BUFFER + leg;
    }
    default: return PREP_SECONDS + ASSIGN_BUFFER + PICKUP_BUFFER + leg; // PLACED
  }
}
