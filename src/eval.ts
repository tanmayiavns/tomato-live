import type { FastifyInstance } from 'fastify';
import type { Role } from './auth.js';
import { redis, tx } from './store.js';

interface Body { riders?: number; restaurants?: number; customers?: number; near: { lat: number; lng: number }; rider_capacity?: number }

const count = { type: 'integer', minimum: 0, maximum: 500, default: 0 };

export async function evalRoutes(app: FastifyInstance) {
  app.post<{ Body: Body }>('/api/eval/actors', {
    schema: { tags: ['eval'], body: { type: 'object', required: ['near'], properties: {
      riders: count, restaurants: count, customers: count,
      rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
      near: { type: 'object', required: ['lat', 'lng'], properties: {
        lat: { type: 'number', minimum: -85, maximum: 85 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
    } } },
  }, async (req) => {
    const { riders = 0, restaurants = 0, customers = 0, near, rider_capacity: capacity = 2 } = req.body;
    // random point within roughly 1 km of `near`
    const jitter = () => ({ lat: near.lat + (Math.random() - 0.5) * 0.015, lng: near.lng + (Math.random() - 0.5) * 0.015 });
    const riderPoints: { id: string; lat: number; lng: number }[] = [];

    const result = await tx(async (c) => {
      const make = async (role: Role, n: number) => {
        const { rows } = await c.query('INSERT INTO users (role) SELECT $1 FROM generate_series(1, $2) RETURNING id', [role, n]);
        return rows.map((r) => ({ id: r.id as string, token: app.jwt.sign({ sub: r.id, role }) }));
      };
      const out = { riders: await make('rider', riders), restaurants: await make('restaurant', restaurants), customers: await make('customer', customers) };
      for (const r of out.riders) {
        await c.query('INSERT INTO riders (user_id, capacity) VALUES ($1, $2)', [r.id, capacity]);
        riderPoints.push({ id: r.id, ...jitter() });
      }
      for (const cu of out.customers) {
        const p = jitter();
        await c.query('UPDATE users SET lat = $2, lng = $3 WHERE id = $1', [cu.id, p.lat, p.lng]);
      }
      for (const r of out.restaurants) {
        const p = jitter();
        await c.query('INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)', [r.id, p.lat, p.lng]);
      }
      return { ...out, riders: out.riders.map((r) => ({ ...r, capacity })) };
    });

    // only after commit, so Redis never holds riders that do not exist
    if (riderPoints.length) {
      const pipe = redis.pipeline();
      for (const p of riderPoints) pipe.geoadd('riders:geo', p.lng, p.lat, p.id).zadd('riders:lastseen', Date.now(), p.id);
      await pipe.exec();
    }
    return result;
  });
}
