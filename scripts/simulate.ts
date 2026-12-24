/**
 * Load simulator: moving riders, orders from placement to delivery, and checks that nothing was ever double-assigned.
 *   npm run simulate -- --base https://your-app.vercel.app
 *   npm run simulate -- --base https://your-app.vercel.app --riders 5 --orders 5 --window 10     (quick live check)
 * Options: --riders 100 --orders 200 --window 120 (seconds over which orders arrive) --capacity 2 --restaurants 10
 *          --customers 40 --speed 10 (movement speed multiplier) --ignore 0.05 (share of offers riders ignore) --timeout 300
 */
import { createHmac, randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const num = (name: string, fallback: number) => Number(arg(name) ?? fallback);
const cfg = {
  base: (arg('base') ?? process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
  riders: num('riders', 100), orders: num('orders', 200), window: num('window', 120), capacity: num('capacity', 2),
  restaurants: num('restaurants', 10), customers: num('customers', 40), speed: num('speed', 10), ignore: num('ignore', 0.05),
  timeout: num('timeout', 300), secret: arg('secret') ?? process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  near: { lat: 17.385, lng: 78.4867 },
};

// ---------- small helpers ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pct = (xs: number[], p: number) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const fmt = (n: number, unit = '') => (Number.isNaN(n) ? '-' : `${n >= 100 ? Math.round(n) : n.toFixed(1)}${unit}`);

interface Point { lat: number; lng: number }
const M_PER_DEG = 111_320;
function moveToward(from: Point, to: Point, meters: number): { pos: Point; arrived: boolean } {
  const dy = (to.lat - from.lat) * M_PER_DEG;
  const dx = (to.lng - from.lng) * M_PER_DEG * Math.cos((from.lat * Math.PI) / 180);
  const dist = Math.hypot(dx, dy);
  if (dist <= Math.max(meters, 25)) return { pos: { ...to }, arrived: true };
  const f = meters / dist;
  return { pos: { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f }, arrived: false };
}

// ---------- http with per-endpoint stats ----------
const stats = new Map<string, { ms: number[]; errors: Map<number, number> }>();
async function api(label: string, method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}, raw?: string) {
  const t0 = performance.now();
  let status = 0; let json: any = null;
  try {
    const res = await fetch(cfg.base + path, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch { status = 0; }
  const ms = performance.now() - t0;
  const s = stats.get(label) ?? { ms: [] as number[], errors: new Map<number, number>() };
  s.ms.push(ms);
  if (status < 200 || status >= 300) s.errors.set(status, (s.errors.get(status) ?? 0) + 1);
  stats.set(label, s);
  return { status, json, ms };
}

// ---------- the world ----------
interface Actor { id: string; token: string }
interface Order {
  id: string; customer: Actor; restaurant: Actor; drop: Point; total: number;
  placedAt: number; readyAt?: number; offerSeenAt?: number; acceptedAt?: number; deliveredAt?: number;
  acceptedBy: Set<string>; failed?: string;
}
interface Task { order: Order; pickup: Point; dropoff: Point }
const orders: Order[] = [];
const counters = { ignoredOffers: 0, lateAccepts: 0, acceptOk: 0, capacityViolations: 0, maxActive: 0 };
let stop = false;

class Rider {
  pos: Point; active = 0; tasks: Task[] = []; seen = new Set<string>(); skipped = new Set<string>();
  constructor(public a: Actor, public capacity: number) { this.pos = { lat: cfg.near.lat + rand(-0.006, 0.006), lng: cfg.near.lng + rand(-0.006, 0.006) }; }

  ping = () => api('ping', 'POST', `/api/riders/${this.a.id}/location`, this.a.token, this.pos);

  async pingLoop() { while (!stop) { await this.ping(); await sleep(5000); } }

  async pollLoop() {
    await sleep(rand(0, 1000));
    while (!stop) {
      const res = await api('offers', 'GET', `/api/riders/${this.a.id}/offers`, this.a.token);
      for (const offer of res.json?.offers ?? []) {
        const order = orders.find((o) => o.id === offer.order_id);
        if (order && !order.offerSeenAt) order.offerSeenAt = Date.now();
        if (this.seen.has(offer.offer_id)) continue;
        this.seen.add(offer.offer_id);
        if (Math.random() < cfg.ignore) { counters.ignoredOffers++; continue; }   // the rider ignores it; it will expire
        const acc = await api('accept', 'POST', `/api/riders/${this.a.id}/offers/${offer.offer_id}/accept`, this.a.token);
        if (acc.status === 200) {
          counters.acceptOk++;
          if (order) { order.acceptedBy.add(this.a.id); order.acceptedAt ??= Date.now(); }
          this.active++;
          counters.maxActive = Math.max(counters.maxActive, this.active);
          if (this.active > this.capacity) counters.capacityViolations++;
          this.tasks.push({ order: order!, pickup: offer.pickup, dropoff: offer.dropoff });
        } else if (acc.status === 409) counters.lateAccepts++;
      }
      await sleep(1000 + rand(-200, 200));
    }
  }

  async driveLoop() {
    const tick = 250;
    const metersPerTick = (20 / 3.6) * cfg.speed * (tick / 1000);
    while (!stop) {
      const task = this.tasks.shift();
      if (!task) { await sleep(200); continue; }
      for (const [leg, target] of [['PICKED_UP', task.pickup], ['DELIVERED', task.dropoff]] as const) {
        for (;;) {
          const m = moveToward(this.pos, target, metersPerTick);
          this.pos = m.pos;
          if (m.arrived || stop) break;
          await sleep(tick);
        }
        const r = await api('status:' + leg, 'POST', `/api/orders/${task.order.id}/status`, this.a.token, { status: leg });
        if (r.status !== 200) task.order.failed = `${leg} -> ${r.status}`;
        if (leg === 'PICKED_UP') await sleep(300);
      }
      task.order.deliveredAt = Date.now();
      this.active--;
    }
  }
}

async function placeOrder(i: number, customers: Actor[], restaurants: Actor[]) {
  const customer = customers[i % customers.length];
  const restaurant = restaurants[i % restaurants.length];
  const drop = { lat: cfg.near.lat + rand(-0.02, 0.02), lng: cfg.near.lng + rand(-0.02, 0.02) };
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Biryani', price: 250, quantity: 1 + (i % 3) }], delivery: drop };
  const created = await api('create order', 'POST', '/api/orders', customer.token, body, { 'idempotency-key': randomUUID() });
  if (created.status !== 201) { orders.push({ id: `failed-${i}`, customer, restaurant, drop, total: 0, placedAt: Date.now(), acceptedBy: new Set(), failed: `create -> ${created.status}` }); return; }
  const order: Order = { id: created.json.id, customer, restaurant, drop, total: created.json.total, placedAt: Date.now(), acceptedBy: new Set() };
  orders.push(order);
  const event = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', cfg.secret).update(`${t}.${event}`).digest('hex');
  const paid = await api('webhook', 'POST', '/api/payments/webhook', null, undefined, { 'x-signature': `t=${t},v1=${sig}` }, event);
  if (paid.status !== 200) { order.failed = `webhook -> ${paid.status}`; return; }
  const accepted = await api('status:ACCEPTED', 'POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  if (accepted.status !== 200) { order.failed = `ACCEPTED -> ${accepted.status}`; return; }
  await sleep(rand(2000, 6000)); // the kitchen cooks
  const ready = await api('status:READY', 'POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status !== 200) { order.failed = `READY -> ${ready.status}`; return; }
  order.readyAt = Date.now();
}

async function watchOne(order: Order) { // follow one order's live stream and count what arrives
  const seen: Record<string, number> = {};
  try {
    const res = await fetch(`${cfg.base}/api/orders/${order.id}/track?token=${order.customer.token}`, { signal: AbortSignal.timeout(cfg.timeout * 1000) });
    const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const m of buf.matchAll(/data: (.*)\n\n/g)) { const t = JSON.parse(m[1]).type; seen[t] = (seen[t] ?? 0) + 1; }
      buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
    }
  } catch { /* timeout */ }
  return seen;
}

// ---------- run ----------
console.log(`Simulating ${cfg.orders} orders and ${cfg.riders} riders (capacity ${cfg.capacity}) against ${cfg.base}`);
const setup = await api('setup', 'POST', '/api/eval/actors', null, {
  riders: cfg.riders, restaurants: cfg.restaurants, customers: cfg.customers, near: cfg.near, rider_capacity: cfg.capacity });
if (setup.status !== 200) { console.error('Could not create test actors:', setup.status, setup.json, '\nIs EVAL_HOOKS=true on the server?'); process.exit(1); }
const actors = setup.json as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };

const riders = actors.riders.map((a) => new Rider(a, cfg.capacity));
await Promise.all(riders.map((r) => r.ping()));
riders.forEach((r) => { void r.pingLoop(); void r.pollLoop(); void r.driveLoop(); });

const started = Date.now();
const placers: Promise<void>[] = [];
for (let i = 0; i < cfg.orders; i++) {
  placers.push((async () => { await sleep((i * cfg.window * 1000) / cfg.orders); await placeOrder(i, actors.customers, actors.restaurants); })());
}
const watchers: Promise<Record<string, number>>[] = [];
const progress = setInterval(() => {
  const n = (f: (o: Order) => unknown) => orders.filter(f).length;
  console.log(`[${Math.round((Date.now() - started) / 1000)}s] placed ${orders.length}  ready ${n((o) => o.readyAt)}  assigned ${n((o) => o.acceptedAt)}  delivered ${n((o) => o.deliveredAt)}  failed ${n((o) => o.failed)}`);
  for (const o of orders.slice(0, 3)) if (o.readyAt && !(o as any).watched) { (o as any).watched = true; watchers.push(watchOne(o)); }
}, 10_000);

const finished = () => orders.length === cfg.orders && orders.every((o) => o.deliveredAt || o.failed);
while (!finished() && Date.now() - started < cfg.timeout * 1000) await sleep(500);
clearInterval(progress);
const elapsed = (Date.now() - started) / 1000;
stop = true;
await sleep(600);
const streams = await Promise.race([Promise.all(watchers), sleep(3000).then(() => [] as Record<string, number>[])]);

// ---------- verify against the server ----------
let serverMismatch = 0;
for (const o of orders.filter((x) => x.deliveredAt)) {
  const r = await api('verify', 'GET', `/api/orders/${o.id}`, o.customer.token);
  if (r.json?.status !== 'DELIVERED' || r.json?.rider_id !== [...o.acceptedBy][0]) serverMismatch++;
}

// ---------- report ----------
const doubles = orders.filter((o) => o.acceptedBy.size > 1);
const delivered = orders.filter((o) => o.deliveredAt);
const failed = orders.filter((o) => o.failed);
const lat = (f: (o: Order) => number | undefined) => orders.map(f).filter((x): x is number => typeof x === 'number' && x >= 0);
const toAccept = lat((o) => (o.readyAt && o.acceptedAt ? (o.acceptedAt - o.readyAt) / 1000 : undefined));
const toOffer = lat((o) => (o.readyAt && o.offerSeenAt ? (o.offerSeenAt - o.readyAt) / 1000 : undefined));
const total = lat((o) => (o.deliveredAt ? (o.deliveredAt - o.placedAt) / 1000 : undefined));

console.log(`\n=== Result after ${Math.round(elapsed)} s ===`);
console.log(`orders delivered:        ${delivered.length} / ${cfg.orders}   (failed: ${failed.length})`);
console.log(`orders given 2+ riders:  ${doubles.length}`);
console.log(`riders over capacity:    ${counters.capacityViolations}  (most orders any rider carried at once: ${counters.maxActive}, limit ${cfg.capacity})`);
console.log(`server disagrees:        ${serverMismatch}`);
console.log(`offers ignored / late accepts rejected: ${counters.ignoredOffers} / ${counters.lateAccepts}`);
console.log(`READY -> offer visible   p50 ${fmt(pct(toOffer, 50), 's')}  p95 ${fmt(pct(toOffer, 95), 's')}  max ${fmt(Math.max(...toOffer), 's')}`);
console.log(`READY -> accepted        p50 ${fmt(pct(toAccept, 50), 's')}  p95 ${fmt(pct(toAccept, 95), 's')}  max ${fmt(Math.max(...toAccept), 's')}`);
console.log(`placed -> delivered      p50 ${fmt(pct(total, 50), 's')}  p95 ${fmt(pct(total, 95), 's')}`);
if (streams.length) console.log(`live streams (first ${streams.length} orders): ${streams.map((s) => JSON.stringify(s)).join(' ')}`);
console.log('\nendpoint                 calls   errors   p50      p95');
for (const [label, s] of [...stats].sort()) {
  const errs = [...s.errors].map(([c, n]) => `${c}x${n}`).join(' ');
  console.log(`${label.padEnd(24)} ${String(s.ms.length).padStart(5)}   ${String([...s.errors.values()].reduce((a, b) => a + b, 0)).padStart(5)}   ${fmt(pct(s.ms, 50), 'ms').padStart(7)}  ${fmt(pct(s.ms, 95), 'ms').padStart(7)}  ${errs}`);
}
for (const o of failed.slice(0, 5)) console.log(`failed order: ${o.failed}`);

const bad = doubles.length > 0 || counters.capacityViolations > 0 || serverMismatch > 0;
console.log(bad ? '\nFAIL: assignment rules were broken' : delivered.length === cfg.orders ? '\nPASS: every order delivered, no double assignment, no rider over capacity' : '\nPARTIAL: no rule was broken, but not every order was delivered in time');
process.exit(bad ? 1 : delivered.length === cfg.orders ? 0 : 2);
