function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

// Tidies stray quotes or spaces, and explains a bad URL without leaking the password.
function urlVar(name: string): string {
  const raw = required(name);
  const value = raw.trim().replace(/^['"]|['"]$/g, '');
  try {
    new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL (length ${raw.length}, starts with "${raw.slice(0, 6)}")`);
  }
  return value;
}

export const config = {
  databaseUrl: urlVar('DATABASE_URL'),
  redisUrl: urlVar('REDIS_URL'),
  jwtSecret: required('JWT_SECRET'),
  webhookSecret: required('WEBHOOK_SECRET'),
  evalHooks: process.env.EVAL_HOOKS === 'true',
  port: Number(process.env.PORT ?? 3000),
};
