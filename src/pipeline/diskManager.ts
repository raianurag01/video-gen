import fs from "fs";
import path from "path";
import { logger } from "../core/logger";
import { getDiskFreeBytes } from "../core/healthCheck";

/**
 * Check if there is enough disk space to proceed with a job.
 * Returns false if free space is below MIN_DISK_FREE_GB.
 */
export function hasEnoughDiskSpace(outputBase: string): boolean {
  const freeBytes = getDiskFreeBytes(outputBase);
  const minGB = parseInt(process.env.MIN_DISK_FREE_GB ?? "10", 10);
  const freeGB = freeBytes / 1e9;
  if (freeGB < minGB) {
    logger.warn({ freeGB: freeGB.toFixed(1), minGB }, "Insufficient disk space for new job");
    return false;
  }
  return true;
}

/**
 * Does this output directory contain paid/finished work product that should
 * never be evicted? Checks for rendered videos, captions and export packages.
 */
export function hasFinishedArtifacts(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath);
    for (const entry of entries) {
      // Rendered video
      if (entry.endsWith(".mp4")) return true;
      // Captions (paid TTS word-timestamps)
      if (entry === "captions.vtt" || entry === "captions.srt") return true;
      // Export package directory
      if (entry === "export") {
        const full = path.join(dirPath, entry);
        try { if (fs.statSync(full).isDirectory()) return true; } catch { /* skip */ }
      }
    }
  } catch {
    // Can't read the directory — treat as no finished artifacts.
  }
  return false;
}

/** Scratch subdirectories that are safe to drop even when the directory itself is kept. */
const SCRATCH_DIRS = ["chunks", "frames"];

/**
 * Does this output directory hold a paid voiceover? Re-voicing costs real TTS money,
 * so a voiced draft that hasn't been rendered yet is kept past retention.
 */
export function hasPaidVoiceover(dirPath: string): boolean {
  try {
    return fs.statSync(path.join(dirPath, "voiceover_scenes")).isDirectory();
  } catch {
    return false;
  }
}

/** Remove scratch subdirectories (render chunks, frames). Returns how many were removed. */
function pruneScratch(dirPath: string): number {
  let pruned = 0;
  for (const name of SCRATCH_DIRS) {
    const full = path.join(dirPath, name);
    if (!fs.existsSync(full)) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
      pruned++;
    } catch {
      // Skip scratch we can't delete
    }
  }
  return pruned;
}

/**
 * Evict old output directories that are older than the retention period.
 *
 * Sweeps every directory under outputBase — not just ones a caller already knows about
 * — since real disk growth comes from every subsystem's output (draft-wizard renders,
 * legacy queue jobs, anything else that writes here), not one of them. `isActive(id)`
 * is the only thing that exempts a directory from eviction, regardless of age, so a
 * job/draft still being worked on can never be swept out from under it.
 * A directory with a paid voiceover (`voiceover_scenes/`, or `hasVoiceover(id)` says
 * the draft's audio is ready) is kept too, but its scratch subdirectories are dropped.
 */
export function evictOldOutputs(
  outputBase: string,
  isActive: (id: string) => boolean,
  retentionDays?: number,
  hasVoiceover: (id: string) => boolean = () => false
): number {
  const retention = retentionDays ?? parseInt(process.env.OUTPUT_RETENTION_DAYS ?? "7", 10);
  const cutoff = Date.now() - retention * 24 * 60 * 60 * 1000;
  let evicted = 0;

  if (!fs.existsSync(outputBase)) return 0;

  try {
    const entries = fs.readdirSync(outputBase, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      // Still in progress (by whatever subsystem owns this id) — never evict regardless of age.
      if (isActive(entry.name)) continue;

      const dirPath = path.join(outputBase, entry.name);

      // Finished work product (rendered videos, captions, export packages) is
      // never evicted — these represent paid renders and are the portfolio.
      if (hasFinishedArtifacts(dirPath)) {
        logger.debug({ dir: entry.name }, "Skipping eviction — directory contains finished artifacts");
        continue;
      }

      try {
        const stat = fs.statSync(dirPath);
        if (stat.mtimeMs < cutoff) {
          if (hasVoiceover(entry.name) || hasPaidVoiceover(dirPath)) {
            if (pruneScratch(dirPath) > 0) {
              logger.info({ dir: entry.name }, "Pruned scratch from voiced draft; kept its voiceover");
            }
            continue;
          }
          fs.rmSync(dirPath, { recursive: true, force: true });
          evicted++;
          logger.info({ dir: entry.name }, "Evicted old output directory");
        }
      } catch {
        // Skip directories we can't stat or delete
      }
    }
  } catch (err) {
    logger.error({ error: (err as Error).message }, "Failed to scan output directory for eviction");
  }

  if (evicted > 0) {
    logger.info({ evicted, retentionDays: retention }, "Output eviction complete");
  }

  return evicted;
}

/**
 * Start a recurring eviction timer. Returns the interval handle for cleanup.
 */
export function startEvictionTimer(
  outputBase: string,
  isActive: (id: string) => boolean,
  intervalHours = 6,
  hasVoiceover?: (id: string) => boolean
): NodeJS.Timeout {
  const intervalMs = intervalHours * 60 * 60 * 1000;
  const timer = setInterval(() => {
    evictOldOutputs(outputBase, isActive, undefined, hasVoiceover);
  }, intervalMs);

  // Run once immediately on startup
  evictOldOutputs(outputBase, isActive, undefined, hasVoiceover);

  logger.info({ intervalHours }, "Disk eviction timer started");
  return timer;
}
