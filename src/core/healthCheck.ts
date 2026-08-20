import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { logger } from "./logger";

export interface CapabilityFlags {
  renderCapable: boolean;
  fireflyEnabled: boolean;
}

/**
 * Resolve the aerender.exe path. Checks (in order):
 * 1. AE_RENDER_PATH env var
 * 2. Common install directories via glob
 * Returns null if not found.
 */
export function resolveAeRenderPath(): string | null {
  const explicit = process.env.AE_RENDER_PATH;
  if (explicit && fs.existsSync(explicit)) return explicit;

  if (process.platform === "win32") {
    const base = "C:\\Program Files\\Adobe";
    if (fs.existsSync(base)) {
      try {
        const dirs = fs.readdirSync(base)
          .filter((d) => d.startsWith("Adobe After Effects"))
          .sort()
          .reverse(); // latest version first
        for (const dir of dirs) {
          const candidate = path.join(base, dir, "Support Files", "aerender.exe");
          if (fs.existsSync(candidate)) return candidate;
        }
      } catch { /* scan failed */ }
    }
  }
  return null;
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
 * Run preflight checks and return capability flags.
 * Call before app.listen().
 */
export function runPreflight(outputBase: string): CapabilityFlags {
  const flags: CapabilityFlags = { renderCapable: false, fireflyEnabled: false };

  // 1. After Effects
  const aePath = resolveAeRenderPath();
  if (aePath) {
    logger.info({ path: aePath }, "After Effects found");
    flags.renderCapable = true;
  } else {
    logger.warn("After Effects not found — render jobs will use mock");
  }

  // 2. Firefly credentials
  if (process.env.ADOBE_CLIENT_ID && process.env.ADOBE_CLIENT_SECRET) {
    logger.info("Firefly credentials present");
    flags.fireflyEnabled = true;
  } else {
    logger.warn("Firefly credentials missing — asset generation disabled");
  }

  // 3. Template file
  const templatePath = process.env.AE_TEMPLATE_PATH
    ? path.resolve(process.env.AE_TEMPLATE_PATH)
    : path.resolve("assets/templates/video_template.aep");
  if (fs.existsSync(templatePath)) {
    logger.info({ path: templatePath }, "AE template found");
  } else {
    logger.warn({ path: templatePath }, "AE template not found — renders will fail");
    flags.renderCapable = false;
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
