import { chromium, type Browser } from "playwright";
import { logger } from "./logger";

// ─────────────────────────────────────────────────────────────────────────────
// One Chromium for the whole process, leased per scene.
//
// Every stage render used to call chromium.launch() itself, so a 15-scene video
// paid 15 cold starts — roughly a second each of process spawn, plus a fresh
// font and CSS parse every time, for a browser that was thrown away seconds
// later. Nothing about a scene render needs process isolation; it needs a clean
// PAGE, which is what a new context gives you at a fraction of the cost.
//
// Contexts still come and go per scene, so no scene can see another's state.
// ─────────────────────────────────────────────────────────────────────────────

let shared: Browser | null = null;
let leases = 0;
/** Pending close, deferred while leases are outstanding. */
let closeTimer: NodeJS.Timeout | null = null;

/** How long an idle browser is kept alive waiting for the next render. */
const IDLE_MS = 30_000;

async function ensure(headless: boolean, slowMo?: number): Promise<Browser> {
  if (shared?.isConnected()) return shared;
  shared = await chromium.launch({ headless, slowMo, timeout: 30_000 });
  logger.info("Browser pool: launched shared Chromium");
  return shared;
}

/**
 * Runs `fn` against the shared browser.
 *
 * The browser is NOT closed when `fn` finishes — it idles briefly so the next
 * scene reuses it, and shuts down on its own if no one comes back. An abort
 * closes it outright, because a cancelled render should not leave a process
 * behind.
 */
export async function withBrowser<T>(
  opts: { headless?: boolean; slowMo?: number; signal?: AbortSignal },
  fn: (browser: Browser) => Promise<T>
): Promise<T> {
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  const browser = await ensure(opts.headless ?? true, opts.slowMo);
  leases++;

  const onAbort = () => { void closeBrowser(); };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await fn(browser);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    leases--;
    if (leases === 0) {
      closeTimer = setTimeout(() => { void closeBrowser(); }, IDLE_MS);
      // Never hold the event loop open just to keep a cache warm.
      closeTimer.unref?.();
    }
  }
}

/** Closes the shared browser now. Safe to call when there isn't one. */
export async function closeBrowser(): Promise<void> {
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  const b = shared;
  shared = null;
  leases = 0;
  if (b) {
    try { await b.close(); } catch { /* already gone */ }
  }
}
