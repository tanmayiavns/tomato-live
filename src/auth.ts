import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import { db, tx } from './store.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
declare module '@fastify/jwt' {
  interface FastifyJWT { payload: { sub: string; role: Role }; user: { sub: string; role: Role } }
}

export const requireRole = (...roles: Role[]) => async (req: FastifyRequest) => {
  try { await req.jwtVerify(); } catch { throw new AppError(401, 'UNAUTHENTICATED', 'Missing or invalid token'); }
  if (!roles.includes(req.user.role)) throw new AppError(403, 'FORBIDDEN', 'Your role cannot do this');
};

const derive = promisify(scrypt) as (password: string, salt: Buffer, len: number) => Promise<Buffer>;

async function hash(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}
async function verify(password: string, stored: string) {
  const [salt, expected] = stored.split(':');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), 32), Buffer.from(expected, 'hex'));
}

const credentials = {
  email: { type: 'string', format: 'email', maxLength: 200 },
  password: { type: 'string', minLength: 8, maxLength: 200 },
};

export async function authRoutes(app: FastifyInstance) {
  app.post<{ Body: { email: string; password: string; role: Role; lat?: number; lng?: number } }>('/api/auth/register', {
    schema: { tags: ['auth'], body: { type: 'object', required: ['email', 'password', 'role'], additionalProperties: false, properties: {
      ...credentials,
      role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
      lat: { type: 'number', minimum: -85, maximum: 85 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
    } } },
  }, async (req, reply) => {
    const { email, password, role, lat, lng } = req.body;
    if (role === 'restaurant' && (lat === undefined || lng === undefined))
      throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need lat and lng');
    const passwordHash = await hash(password);
    const id = await tx(async (c) => {
      const res = await c.query(
        'INSERT INTO users (role, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id',
        [role, email.toLowerCase(), passwordHash]);
      if (!res.rowCount) throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
      const userId: string = res.rows[0].id;
      if (role === 'rider') await c.query('INSERT INTO riders (user_id) VALUES ($1)', [userId]);
      if (role === 'restaurant') await c.query('INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)', [userId, lat, lng]);
      return userId;
    });
    return reply.code(201).send({ id, role, token: app.jwt.sign({ sub: id, role }) });
  });

  app.post<{ Body: { email: string; password: string } }>('/api/auth/login', {
    schema: { tags: ['auth'], body: { type: 'object', required: ['email', 'password'], properties: credentials } },
  }, async (req) => {
    const { rows } = await db.query('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email.toLowerCase()]);
    const user = rows[0];
    if (!user || !(await verify(req.body.password, user.password_hash)))
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    return { id: user.id, role: user.role, token: app.jwt.sign({ sub: user.id, role: user.role }) };
  });
}
