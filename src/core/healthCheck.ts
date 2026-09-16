import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { logger } from "./logger";
import { FFMPEG, FFPROBE } from "./ffmpeg";

export interface CapabilityFlags {
  /**
   * Whether this machine can render video at all.
   *
   * Until now this meant "After Effects is installed", checked by hunting for
   * aerender.exe — a renderer that no longer exists in this codebase. Every
   * boot logged two warnings about a missing AE install and a missing .aep
   * template, and reported renderCapable:false on a machine that renders fine.
   * It now means what it says: ffmpeg and ffprobe are runnable.
   */
  renderCapable: boolean;
}


/**
 * Free disk space in bytes, available to this user, on the volume holding
 * `dirPath` (or its nearest existing parent).
 *
 * This shelled out to wmic, which current Windows 11 no longer ships: the call
 * failed, the catch returned Infinity, and the low-disk guard never fired.
 */
export function getDiskFreeBytes(dirPath: string): number {
  try {
    let dir = path.resolve(dirPath);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch (err) {
    logger.warn({ dirPath, error: (err as Error).message }, "Could not read free disk space");
    return Infinity; // Can't determine — don't block startup
  }
}

/**
 * Are ffmpeg and ffprobe both runnable?
 *
 * Checked by actually invoking them rather than by looking for a file: a path
 * that exists but will not execute is the failure worth catching, and it is the
 * one a filesystem check misses.
 */
export function checkFfmpeg(): { ok: boolean; version?: string } {
  try {
    const out = execFileSync(FFMPEG, ["-version"], { stdio: "pipe", timeout: 10_000 }).toString();
    execFileSync(FFPROBE, ["-version"], { stdio: "pipe", timeout: 10_000 });
    const firstLine = out.split(/\r?\n/)[0] ?? "";
    return { ok: true, version: firstLine.replace(/^ffmpeg version /, "").split(" ")[0] };
  } catch {
    return { ok: false };
  }
}

/**
 * Run preflight checks and return capability flags.
 * Call before app.listen().
 */
export function runPreflight(outputBase: string): CapabilityFlags {
  const flags: CapabilityFlags = { renderCapable: false };

  // 1. ffmpeg — the actual renderer
  const ff = checkFfmpeg();
  if (ff.ok) {
    logger.info({ version: ff.version }, "ffmpeg found");
    flags.renderCapable = true;
  } else {
    logger.error(
      "ffmpeg or ffprobe not runnable — rendering will fail. Install ffmpeg, or set FFMPEG_PATH/FFPROBE_PATH."
    );
  }

  // 2. Disk space
  const freeBytes = getDiskFreeBytes(outputBase);
  const freeGB = freeBytes / 1e9;
  const minGB = parseInt(process.env.MIN_DISK_FREE_GB ?? "10", 10);
  if (freeGB < 2) {
    logger.fatal({ freeGB: freeGB.toFixed(1) }, "Critical: < 2 GB disk space — refusing to start");
    throw new Error(`Insufficient disk space: ${freeGB.toFixed(1)} GB`);
  } else if (freeGB < minGB) {
    logger.warn({ freeGB: freeGB.toFixed(1), minGB }, "Low disk space");
  } else {
    logger.info({ freeGB: freeGB.toFixed(1) }, "Disk space OK");
  }

  return flags;
}
