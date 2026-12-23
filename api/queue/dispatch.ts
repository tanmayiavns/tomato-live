// Vercel calls this function for every message on the "dispatch" topic (see vercel.json).
import { QueueClient } from '@vercel/queue';
import { handleJob } from '../../src/dispatch.js';
import type { Job } from '../../src/queue.js';

const queue = new QueueClient();

export default queue.handleNodeCallback(async (message) => {
  await handleJob(message as Job);
});
