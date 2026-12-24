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
    try {
      const { send } = await import('@vercel/queue');
      await send(TOPIC, job, { delaySeconds: delay });
    } catch (err) {
      // fallback: keep the work alive after the response is sent instead of losing the job
      console.error('Vercel Queues send failed, running the job in the background:', (err as Error).message);
      const { waitUntil } = await import('@vercel/functions');
      waitUntil(new Promise<void>((resolve) => setTimeout(resolve, Math.min(delay, 20) * 1000))
        .then(() => handler?.(job)).catch((e) => console.error('fallback job failed', job, e)));
    }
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
