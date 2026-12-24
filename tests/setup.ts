// Use a separate database for tests when TEST_DATABASE_URL / TEST_REDIS_URL are set.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL;
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
process.env.EVAL_HOOKS = 'true';
process.env.WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.QUEUE_MODE = 'manual';
process.env.RATE_LIMIT = 'off';
