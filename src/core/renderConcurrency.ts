import { logger } from "./logger";

// Each render (full video or a single-scene patch) launches its own headless Chromium +
// ffmpeg pipeline. A single render is well-behaved (scenes render sequentially, one browser
// at a time — see videoRenderer.ts), but nothing previously stopped two different requests
// (different drafts, different browser tabs) from each spinning up their own independent
// pipeline at the same time, with RAM/CPU scaling unbounded with concurrent renders. This
// caps how many render jobs run at once; anything past the cap queues FIFO.
const MAX_CONCURRENT_RENDERS = parseInt(process.env.MAX_CONCURRENT_RENDERS ?? "2", 10);

let active = 0;
let draining = false;
const waiting: Array<{ start: () => void; reject: (err: Error) => void }> = [];

const shuttingDown = () => new Error("Server is shutting down");

function acquire(): Promise<void> {
  if (draining) return Promise.reject(shuttingDown());
  if (active < MAX_CONCURRENT_RENDERS) {
    active++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    waiting.push({
      start: () => {
        active++;
        resolve();
      },
      reject,
    });
  });
}

function release(): void {
  active--;
  const next = waiting.shift();
  if (next) next.start();
}

/**
 * Shutdown: refuse new and queued renders, then wait for running ones to finish
 * or for `timeoutMs` to pass. Resolves true when everything finished in time.
 */
export async function drainRenders(timeoutMs: number): Promise<boolean> {
  draining = true;
  for (const w of waiting.splice(0)) w.reject(shuttingDown());
  const deadline = Date.now() + timeoutMs;
  while (active > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  return active === 0;
}

/**
 * Runs a render job under the global concurrency cap. Extra jobs beyond
 * MAX_CONCURRENT_RENDERS wait in FIFO order for a slot instead of all running at once.
 */
export async function runUnderRenderLimit<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_RENDERS) {
    logger.info({ label, active, queued: waiting.length + 1, max: MAX_CONCURRENT_RENDERS }, "Render queued — concurrency limit reached");
  }
  await acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
