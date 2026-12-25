import { afterAll, describe, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import { db, redis, tx } from '../src/store.js';

afterAll(async () => { await db.end(); redis.disconnect(); });

describe('transactions', () => {
  it('run again, from the start, when the connection breaks before commit', async () => {
    let runs = 0;
    const out = await tx(async (c) => {
      runs++;
      await c.query('SELECT 1');
      if (runs === 1) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return 'done';
    });
    expect(out).toBe('done');
    expect(runs).toBe(2);
  });

  it('give up after three tries, and never repeat ordinary errors', async () => {
    let transient = 0;
    await expect(tx(async () => { transient++; throw Object.assign(new Error('Connection terminated'), { code: 'ECONNRESET' }); })).rejects.toThrow('Connection terminated');
    expect(transient).toBe(3);
    let plain = 0;
    await expect(tx(async () => { plain++; throw new AppError(409, 'NOPE', 'no'); })).rejects.toThrow('no');
    expect(plain).toBe(1);
  });

  it('leave the pool healthy after a failure', async () => {
    await expect(tx(async (c) => { await c.query('SELECT 1/0'); })).rejects.toThrow();
    expect((await db.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
  });
});
