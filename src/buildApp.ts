import type { FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { authRoutes } from './auth.js';
import { config } from './config.js';
import { AppError, registerErrors } from './errors.js';
import { evalRoutes } from './eval.js';
import { orderRoutes } from './orders.js';
import { paymentRoutes } from './payments.js';
import { registerRateLimit } from './ratelimit.js';
import { riderRoutes } from './riders.js';
import { delayRoutes } from './delays.js';
import { supportRoutes } from './support.js';
import { trackingRoutes } from './tracking.js';
import { db, redis } from './store.js';

declare module 'fastify' {
  interface FastifyRequest { rawBody?: string }
}

export async function buildApp(app: FastifyInstance) {
  // keep the raw JSON text: the payment webhook signature is computed over it
  registerErrors(app);
  // keep the exact request bytes: the payment webhook signature is computed over them
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    if (!body) return done(null, {});
    try { done(null, JSON.parse(body as string)); } catch { done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'), undefined); }
  });

  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: '12h' } });
  registerRateLimit(app);
  await app.register(swagger, { openapi: {
    info: { title: 'Tomato Live', version: '1.0.0' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  app.get('/', { schema: { hide: true } }, async () => ({ name: 'Tomato Live API', docs: '/docs', health: '/health' }));
  app.get('/health', async () => {
    await Promise.all([db.query('SELECT 1'), redis.ping()]);
    return { status: 'ok' };
  });
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(delayRoutes);
  await app.register(supportRoutes);
  if (config.evalHooks) await app.register(evalRoutes);
  return app;
}
