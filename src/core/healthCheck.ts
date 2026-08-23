import fs from "fs";
import path from "path";
import { execSync } from "child_process";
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
  fireflyEnabled: boolean;
}


/**
 * Get free disk space in bytes for the volume containing `dirPath`.
 * Windows-only implementation using wmic.
 */
export function getDiskFreeBytes(dirPath: string): number {
  try {
    const resolved = path.resolve(dirPath);
    const drive = resolved.charAt(0).toUpperCase();
    if (process.platform === "win32") {
      const out = execSync(
        `wmic logicaldisk where "DeviceID='${drive}:'" get FreeSpace /format:value`,
        { encoding: "utf8" }
      );
      const match = out.match(/FreeSpace=(\d+)/);
      return match ? parseInt(match[1], 10) : Infinity;
    }
    // Unix fallback
    const out = execSync(`df -B1 "${resolved}" | tail -1 | awk '{print $4}'`, { encoding: "utf8" });
    return parseInt(out.trim(), 10) || Infinity;
  } catch {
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
    const out = execSync(`"${FFMPEG}" -version`, { stdio: "pipe", timeout: 10_000 }).toString();
    execSync(`"${FFPROBE}" -version`, { stdio: "pipe", timeout: 10_000 });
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
  const flags: CapabilityFlags = { renderCapable: false, fireflyEnabled: false };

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

  // 2. Firefly credentials
  if (process.env.ADOBE_CLIENT_ID && process.env.ADOBE_CLIENT_SECRET) {
    logger.info("Firefly credentials present");
    flags.fireflyEnabled = true;
  } else {
    logger.warn("Firefly credentials missing — asset generation disabled");
  }

  // 4. Disk space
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
