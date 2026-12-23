// Job queue. On Vercel it is Vercel Queues (delayed messages, consumer in api/queue/dispatch.ts).
// Locally it is in-process timers, and in tests (QUEUE_MODE=manual) jobs wait until a test runs them.
export type Job =
  | { type: 'dispatch'; orderId: string; attempt?: number }
  | { type: 'expire'; offerId: string }
  | { type: 'drain' };

type Handler = (job: Job) => Promise<void>;
let handler: Handler | null = null;
export const setJobHandler = (h: Handler) => { handler = h; };

const mode = process.env.QUEUE_MODE ?? (process.env.VERCEL ? 'vercel' : 'local');
export const TOPIC = 'dispatch';

export const manualQueue: { job: Job; at: number }[] = [];

export async function enqueue(job: Job, delaySeconds = 0): Promise<void> {
  const delay = Math.max(0, Math.ceil(delaySeconds));
  if (mode === 'vercel') {
    const { send } = await import('@vercel/queue');
    await send(TOPIC, job, { delaySeconds: delay });
  } else if (mode === 'manual') {
    manualQueue.push({ job, at: Date.now() + delay * 1000 });
  } else {
    const timer = setTimeout(() => {
      handler?.(job).catch((err) => console.error('queue job failed', job, err));
    }, delay * 1000);
    timer.unref();
  }
}

/** Test helper: run queued jobs concurrently. With `all`, delays are ignored. Returns how many ran. */
export async function runJobs(all = false): Promise<number> {
  const now = Date.now();
  const due = manualQueue.filter((q) => all || q.at <= now);
  for (const q of due) manualQueue.splice(manualQueue.indexOf(q), 1);
  await Promise.all(due.map((q) => handler!(q.job)));
  return due.length;
}
