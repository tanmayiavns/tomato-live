# Tomato Live

Order dispatch and live tracking backend.

## Deploy to Vercel (Neon + Upstash)
You need Node.js 22 or newer, Git, and accounts on GitHub, Vercel, Neon and Upstash.

1. Push this folder to a public GitHub repo. Never commit `.env`.
2. Create a Neon database and an Upstash Redis database in the same region.
3. Copy `.env.example` to `.env` (Windows: `copy .env.example .env`). Set:
   - `DATABASE_URL`: Neon's **pooled** connection string
   - `REDIS_URL`: Upstash's `rediss://` URL (not the REST URL)
   - `JWT_SECRET`: a long random string
4. Create the tables: `npm install` then `npm run migrate`
5. In Vercel, import the GitHub repo and add these environment variables:
   `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_HOOKS=true`.
   Set the function region close to your databases.
6. Deploy, then open `https://<your-app>.vercel.app/health` (should show `{"status":"ok"}`) and `/docs`.

## Run locally (optional, needs Docker)
```
cp .env.example .env
docker compose up -d
npm install
npm run migrate
npm run dev
```
API docs: http://localhost:3000/docs
