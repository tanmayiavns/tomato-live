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

// Errors that mean "the connection failed or the database rolled us back", not "the request is wrong".
const TRANSIENT = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08006', '53300', '40001', '40P01']);
export const isTransient = (e: any) =>
  TRANSIENT.has(e?.code) || /Connection terminated|connection timeout|terminating connection|timeout exceeded when trying to connect/i.test(e?.message ?? '');
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Plain queries in this app are reads, so a query that hit a dropped connection is simply tried again.
const rawQuery = db.query.bind(db) as (...args: any[]) => Promise<any>;
(db as any).query = async (...args: any[]) => {
  for (let attempt = 1; ; attempt++) {
    try { return await rawQuery(...args); }
    catch (err) {
      if (attempt >= 3 || !isTransient(err)) throw err;
      await pause(50 * attempt);
    }
  }
};

/**
 * Run `fn` in one transaction. If the connection breaks or the database aborts the transaction
 * (dropped connection, deadlock, serialization failure) nothing was committed, so it is run again.
 * `fn` must therefore only touch the database.
 */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let client: pg.PoolClient | undefined;
    let broken: Error | undefined;
    try {
      client = await db.connect();
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      if (client) { try { await client.query('ROLLBACK'); } catch (e) { broken = e as Error; } }
      if (isTransient(err)) broken = err as Error;      // a broken connection must not go back into the pool
      if (attempt < attempts && isTransient(err)) { await pause(50 * attempt); continue; }
      throw err;
    } finally {
      client?.release(broken);
    }
  }
}
