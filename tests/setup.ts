import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
process.env.EVAL_HOOKS = 'true';
process.env.WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
