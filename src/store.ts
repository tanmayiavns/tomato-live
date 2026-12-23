import pg from 'pg';
import { Redis } from 'ioredis';
import { config } from './config.js';

export const db = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 10_000,      // let go of idle connections before the server drops them
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
});
// a connection dropped while idle must not crash the process; the pool opens a new one
db.on('error', (err) => console.error('postgres pool error:', err.message));
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
