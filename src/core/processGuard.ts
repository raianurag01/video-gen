import treeKill from "tree-kill";
import { logger } from "./logger";

/** PID of the currently running render process, if any. */
let activeRenderPid: number | null = null;

/**
 * Track a render process PID so it can be cleaned up on exit.
 */
export function setActiveRenderPid(pid: number | null): void {
  activeRenderPid = pid;
}

/**
 * Kill a render process tree by PID. Safe to call if PID is null or already dead.
 */
export function killRenderProcess(pid: number | null): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    treeKill(pid, "SIGKILL", (err) => {
      if (err) {
        logger.warn({ pid, error: err.message }, "Failed to kill render process");
      } else {
        logger.info({ pid }, "Killed render process tree");
      }
      resolve();
    });
  });
}

// The orphan sweep that used to live here killed every aerender.exe and
// AfterFX.com on the machine, by image name. It was removed with the After
// Effects renderer, and deliberately NOT reimplemented for the processes that
// replaced them.
//
// The obvious translation — taskkill /IM ffmpeg.exe — would kill the user's own
// unrelated encodes, and /IM chrome.exe would close their browser. Killing by
// image name was only ever tolerable because aerender is rare. Tracked PIDs are
// killed by tree below, which is the part that was doing the real work anyway.

/**
 * Register shutdown handlers. Call once at startup.
 */
export function registerProcessGuard(): void {
  const cleanup = () => {
    if (activeRenderPid) {
      try { treeKill(activeRenderPid, "SIGKILL"); } catch { /* best-effort */ }
    }
  };

  process.on("exit", cleanup);
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  process.on("uncaughtException", (err) => {
    logger.fatal({ error: err.message }, "Uncaught exception — cleaning up");
    cleanup();
    process.exit(1);
  });

  logger.info("Process guard registered");
}
