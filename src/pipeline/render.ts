import fs from "fs";
import path from "path";
import { logger, jobLogger } from "../core/logger";
import { resolveAeRenderPath } from "../core/healthCheck";
import { setActiveRenderPid, killRenderProcess } from "../core/processGuard";

// Nexrender uses CommonJS default export
// eslint-disable-next-line @typescript-eslint/no-var-requires
let nexrender: any;
try {
  nexrender = require("@nexrender/core");
} catch {
  logger.warn("@nexrender/core not available — AE rendering disabled");
}

interface TemplateLayer {
  name: string;
  type: "text" | "image" | "audio";
  required: boolean;
  dimensions?: [number, number];
  formats?: string[];
}

interface TemplateManifest {
  templateVersion: string;
  composition: string;
  width: number;
  height: number;
  fps: number;
  layers: TemplateLayer[];
}

export interface RenderAssets {
  /** Map of layer name → value (text string, or file path for image/audio) */
  [layerName: string]: string;
}

export interface RenderResult {
  outputFile: string;
  durationMs: number;
  templateVersion: string;
}

const MANIFEST_PATH = path.resolve("assets/templates/template-manifest.json");
const DEFAULT_TIMEOUT_MS = parseInt(process.env.AE_RENDER_TIMEOUT ?? "1800", 10) * 1000;

/**
 * Load and parse the template manifest.
 */
export function loadManifest(): TemplateManifest {
  const raw = fs.readFileSync(MANIFEST_PATH, "utf8");
  return JSON.parse(raw) as TemplateManifest;
}

/**
 * Validate that all required layers have assets provided.
 */
export function validateAssets(manifest: TemplateManifest, assets: RenderAssets): string[] {
  const errors: string[] = [];
  for (const layer of manifest.layers) {
    if (layer.required && !assets[layer.name]) {
      errors.push(`Missing required asset for layer "${layer.name}" (type: ${layer.type})`);
    }
    // Validate file existence for image/audio assets
    if (assets[layer.name] && layer.type !== "text") {
      const filePath = assets[layer.name];
      if (!fs.existsSync(filePath)) {
        errors.push(`Asset file not found for layer "${layer.name}": ${filePath}`);
      }
    }
  }
  return errors;
}

/**
 * Build a nexrender job configuration from manifest + assets.
 */
function buildNexrenderJob(manifest: TemplateManifest, assets: RenderAssets, outputDir: string) {
  const templatePath = process.env.AE_TEMPLATE_PATH
    ? path.resolve(process.env.AE_TEMPLATE_PATH)
    : path.resolve("assets/templates/video_template.aep");

  const nexAssets: any[] = [];

  for (const layer of manifest.layers) {
    const value = assets[layer.name];
    if (!value) continue;

    if (layer.type === "text") {
      nexAssets.push({
        type: "data",
        layerName: layer.name,
        property: "Source Text",
        value,
        composition: manifest.composition,
      });
    } else if (layer.type === "image" || layer.type === "audio") {
      nexAssets.push({
        type: layer.type === "image" ? "image" : "audio",
        src: `file://${path.resolve(value).replace(/\\/g, "/")}`,
        layerName: layer.name,
        composition: manifest.composition,
      });
    }
  }

  const outputFile = path.join(outputDir, "final.mp4");

  return {
    template: {
      src: `file://${templatePath.replace(/\\/g, "/")}`,
      composition: manifest.composition,
      outputModule: "H.264 - Match Render Settings - 15 Mbps",
      outputExt: "mp4",
    },
    assets: nexAssets,
    actions: {
      postrender: [
        {
          module: "@nexrender/action-copy",
          output: outputFile,
        },
      ],
    },
  };
}

/**
 * Render a video using After Effects via nexrender.
 * Includes timeout, abort signal handling, and process tree kill.
 */
export async function renderWithAfterEffects(
  assets: RenderAssets,
  outputDir: string,
  jobId: string,
  signal?: AbortSignal
): Promise<RenderResult> {
  if (!nexrender) {
    throw new Error("@nexrender/core is not installed");
  }

  const log = jobLogger(jobId);
  const manifest = loadManifest();

  // Validate
  const errors = validateAssets(manifest, assets);
  if (errors.length > 0) {
    throw new Error(`Asset validation failed:\n${errors.join("\n")}`);
  }

  // Ensure output directory
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  const job = buildNexrenderJob(manifest, assets, outputDir);
  const aePath = resolveAeRenderPath();
  if (!aePath) {
    throw new Error("aerender.exe not found");
  }

  log.info({ templateVersion: manifest.templateVersion, timeout: DEFAULT_TIMEOUT_MS }, "Starting AE render");
  const startTime = Date.now();

  let renderPid: number | null = null;

  // Abort signal listener
  const abortHandler = () => {
    log.warn("Render cancelled by user — killing process");
    killRenderProcess(renderPid);
  };
  signal?.addEventListener("abort", abortHandler, { once: true });

  try {
    const renderPromise = nexrender.render(job, {
      binary: aePath,
      workpath: path.join(outputDir, ".nexrender"),
      skipCleanup: false,
      addLicense: false,
      onRenderProgress: (jobRef: any) => {
        if (jobRef.renderProgress !== undefined) {
          log.info({ progress: jobRef.renderProgress }, "Render progress");
        }
      },
      onInstanceSpawn: (instance: any, _job: any) => {
        if (instance.pid) {
          renderPid = instance.pid;
          setActiveRenderPid(renderPid);
          log.info({ pid: renderPid }, "aerender process spawned");
        }
      },
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        log.error({ timeout: DEFAULT_TIMEOUT_MS }, "Render timeout exceeded — killing process");
        killRenderProcess(renderPid);
        reject(new Error(`Render timeout exceeded (${DEFAULT_TIMEOUT_MS / 1000}s)`));
      }, DEFAULT_TIMEOUT_MS);
      // Clean up timer if render completes first
      renderPromise.then(() => clearTimeout(timer), () => clearTimeout(timer));
    });

    await Promise.race([renderPromise, timeoutPromise]);

    const outputFile = path.join(outputDir, "final.mp4");
    if (!fs.existsSync(outputFile) || fs.statSync(outputFile).size === 0) {
      throw new Error("Render completed but output file is missing or empty");
    }

    const durationMs = Date.now() - startTime;
    log.info({ durationMs, outputFile }, "Render completed successfully");

    return {
      outputFile,
      durationMs,
      templateVersion: manifest.templateVersion,
    };
  } finally {
    setActiveRenderPid(null);
    signal?.removeEventListener("abort", abortHandler);

    // Clean up nexrender temp directory
    const workpath = path.join(outputDir, ".nexrender");
    try {
      if (fs.existsSync(workpath)) fs.rmSync(workpath, { recursive: true, force: true });
    } catch { /* non-fatal */ }
  }
}
