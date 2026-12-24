import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import { redis } from './store.js';

// Generous limits: they stop abuse, not a load test. Everything can be tuned or switched off with env vars.
const limit = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const WINDOW_MS = 60_000;

const memory = new Map<string, { count: number; reset: number }>();
function hitMemory(key: string) {
  const now = Date.now();
  let e = memory.get(key);
  if (!e || e.reset <= now) {
    e = { count: 0, reset: now + WINDOW_MS };
    memory.set(key, e);
    if (memory.size > 20_000) for (const [k, v] of memory) if (v.reset <= now) memory.delete(k);
  }
  e.count++;
  return e;
}

const COUNT = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {c, redis.call('PTTL', KEYS[1])}`;

async function hitRedis(key: string) {
  const [count, ttl] = (await redis.eval(COUNT, 1, key, WINDOW_MS)) as [number, number];
  return { count, reset: Date.now() + Math.max(ttl, 0) };
}

export const resetRateLimits = () => memory.clear();

export function registerRateLimit(app: FastifyInstance) {
  const who = (req: FastifyRequest) => {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) {
      try { return `u:${app.jwt.verify<{ sub: string }>(h.slice(7)).sub}`; } catch { /* bad token: counted by address */ }
    }
    return `ip:${req.ip}`;
  };

  app.addHook('onRequest', async (req, reply) => {
    if (process.env.RATE_LIMIT === 'off') return;
    const path = req.url.split('?')[0];
    if (path === '/health' || path.startsWith('/docs') || path.startsWith('/api/eval/') || path === '/api/payments/webhook') return;

    let max: number, hit: { count: number; reset: number };
    try {
      if (req.method === 'POST' && path.startsWith('/api/auth/')) {          // guessing passwords: counted per address, shared across servers
        max = limit('RATE_LIMIT_AUTH', 60); hit = await hitRedis(`rl:auth:${req.ip}`);
      } else if (req.method === 'POST' && path === '/api/support/ask') {     // costs money when a model is used
        max = limit('RATE_LIMIT_SUPPORT', 30); hit = await hitRedis(`rl:support:${who(req)}`);
      } else {                                                               // everything else: per person, per server instance
        max = limit('RATE_LIMIT_GENERAL', 1200); hit = hitMemory(`g:${who(req)}`);
      }
    } catch (err) {
      req.log.error(err, 'rate limiter unavailable, allowing the request'); // fail open
      return;
    }
    reply.header('x-ratelimit-limit', max);
    reply.header('x-ratelimit-remaining', Math.max(0, max - hit.count));
    reply.header('x-ratelimit-reset', Math.ceil(hit.reset / 1000));
    if (hit.count > max) {
      reply.header('retry-after', Math.max(1, Math.ceil((hit.reset - Date.now()) / 1000)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down and try again shortly');
    }
  });
}
