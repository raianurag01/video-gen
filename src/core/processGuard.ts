import { execSync } from "child_process";
import treeKill from "tree-kill";
import { logger } from "./logger";

/** PID of the currently running aerender process, if any. */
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

/**
 * Kill any orphaned aerender.exe / AfterFX.com processes on Windows.
 * Best-effort — errors are swallowed.
 */
function cleanupOrphanProcesses(): void {
  if (process.platform !== "win32") return;
  try {
    const targets = ["aerender.exe", "AfterFX.com"];
    for (const name of targets) {
      try {
        execSync(`taskkill /F /IM ${name} /T 2>nul`, { stdio: "ignore" });
        logger.info({ process: name }, "Killed orphan process");
      } catch {
        // Process not running — fine
      }
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Register shutdown handlers. Call once at startup.
 */
export function registerProcessGuard(): void {
  const cleanup = () => {
    if (activeRenderPid) {
      try { treeKill(activeRenderPid, "SIGKILL"); } catch { /* best-effort */ }
    }
    cleanupOrphanProcesses();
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
