import { describe, expect, it } from 'vitest';
import { computeEtaSeconds, travelSeconds } from '../src/eta.js';

const restaurant = { lat: 17.0, lng: 78.0 };
const drop = { lat: 17.0, lng: 78.05 };            // about 5.3 km east
const at = (km: number) => ({ lat: 17.0 + km / 111, lng: 78.0 });

describe('ETA', () => {
  it('shrinks as the rider gets closer to the customer', () => {
    const far = computeEtaSeconds({ status: 'PICKED_UP', rider: { lat: 17.0, lng: 78.0 }, riderAssigned: true, restaurant, drop });
    const near = computeEtaSeconds({ status: 'PICKED_UP', rider: { lat: 17.0, lng: 78.04 }, riderAssigned: true, restaurant, drop });
    expect(far!).toBeGreaterThan(near!);
    expect(far!).toBeGreaterThan(10 * 60);  // 5 km at city speed is more than 10 minutes
    expect(far!).toBeLessThan(40 * 60);     // and less than 40
  });

  it('counts the ride to the restaurant while the rider is still heading there', () => {
    const base = { status: 'READY', riderAssigned: true, restaurant, drop } as const;
    const near = computeEtaSeconds({ ...base, rider: at(0.2) })!;
    const far = computeEtaSeconds({ ...base, rider: at(3) })!;
    expect(far - near).toBeGreaterThan(travelSeconds(at(3), restaurant) - travelSeconds(at(0.2), restaurant) - 2);
    expect(far).toBeGreaterThan(near);
  });

  it('is longest before the restaurant accepts, and counts down the kitchen time', () => {
    const base = { rider: null, riderAssigned: false, restaurant, drop };
    const placed = computeEtaSeconds({ ...base, status: 'PLACED' })!;
    const justAccepted = computeEtaSeconds({ ...base, status: 'ACCEPTED', acceptedAt: new Date() })!;
    const accepted10Ago = computeEtaSeconds({ ...base, status: 'ACCEPTED', acceptedAt: new Date(Date.now() - 600_000) })!;
    const ready = computeEtaSeconds({ ...base, status: 'READY' })!;
    expect(placed).toBeGreaterThanOrEqual(justAccepted);
    expect(justAccepted - accepted10Ago).toBeGreaterThan(590);
    expect(accepted10Ago).toBeGreaterThan(ready);
  });

  it('is 0 when delivered and null when cancelled', () => {
    const base = { rider: null, riderAssigned: false, restaurant, drop };
    expect(computeEtaSeconds({ ...base, status: 'DELIVERED' })).toBe(0);
    expect(computeEtaSeconds({ ...base, status: 'CANCELLED' })).toBeNull();
  });
});
