import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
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
    const make = (role: 'rider' | 'restaurant' | 'customer', n: number) =>
      Array.from({ length: n }, () => { const id = randomUUID(); return { id, token: app.jwt.sign({ sub: id, role }), role, ...jitter() }; });
    const r = make('rider', riders), rest = make('restaurant', restaurants), cust = make('customer', customers);
    const everyone = [...r, ...rest, ...cust];

    // a handful of bulk statements, however many actors are asked for
    await tx(async (c) => {
      if (everyone.length)
        await c.query(
          `INSERT INTO users (id, role, lat, lng)
           SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])`,
          [everyone.map((a) => a.id), everyone.map((a) => a.role),
            everyone.map((a) => (a.role === 'customer' ? a.lat : null)), everyone.map((a) => (a.role === 'customer' ? a.lng : null))]);
      if (r.length) await c.query('INSERT INTO riders (user_id, capacity) SELECT unnest($1::uuid[]), $2', [r.map((a) => a.id), capacity]);
      if (rest.length)
        await c.query('INSERT INTO restaurants (user_id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])',
          [rest.map((a) => a.id), rest.map((a) => a.lat), rest.map((a) => a.lng)]);
    });

    // only after the commit, so Redis never holds riders that do not exist
    if (r.length) {
      const pipe = redis.pipeline();
      const now = Date.now();
      for (const a of r) pipe.geoadd('riders:geo', a.lng, a.lat, a.id).zadd('riders:lastseen', now, a.id);
      await pipe.exec();
    }
    return {
      riders: r.map((a) => ({ id: a.id, token: a.token, capacity })),
      restaurants: rest.map((a) => ({ id: a.id, token: a.token })),
      customers: cust.map((a) => ({ id: a.id, token: a.token })),
    };
  });
}
