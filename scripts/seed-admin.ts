import pg from 'pg';
import { hashPassword } from '../src/password.js';

const email = process.env.ADMIN_EMAIL;
const password = process.env.ADMIN_PASSWORD;
if (!email || !password || password.length < 8) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (8+ characters)');

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query(
  `INSERT INTO users (role, email, password_hash) VALUES ('admin', $1, $2)
   ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
  [email.toLowerCase(), await hashPassword(password)]);
await client.end();
console.log(`admin ${email} ready`);
