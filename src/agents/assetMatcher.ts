import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { fetchStockClip } from "../services/pexels";
import { mapWithConcurrency } from "../core/concurrency";
import { logger } from "../core/logger";

const execFileAsync = promisify(execFile);
const FFMPEG   = process.env.FFMPEG_PATH ?? "ffmpeg";
const BROLL_DIR = path.resolve(__dirname, "../../assets/images/broll");

export interface Scene {
  sceneId: number;
  text: string;
  visualCue: string;
  durationEstimate: number;
  actionMarker: "zoom_in" | "zoom_out" | "none";
  brollAssetPath?: string;
  [key: string]: unknown;
}

const KEYWORD_LIST: string[] = [
  "tech","code","server","cloud","chart","graph","data","browser",
  "network","api","cpu","gpu","binary","module","runtime","edge",
  "growth","decline","rise","fall","wave","arrow","rocket","dollar",
  "money","coin","lock","shield","ai","robot","brain","eye","globe",
  "map","file","folder","gear","tool","light","spark","bar","line",
  "pie","screen","phone","laptop","wasm","docker","rust","node",
];

function extractKeyword(text: string, visualCue: string): string {
  const combined = (visualCue + " " + text).toLowerCase().replace(/[^a-z\s]/g, " ");
  for (const kw of KEYWORD_LIST) {
    if (new RegExp(`\\b${kw}\\b`).test(combined)) return kw;
  }
  const first = visualCue.match(/\b([a-zA-Z]{3,})\b/);
  return first ? first[1].toLowerCase() : "scene";
}

function findLocalAsset(keyword: string): string | null {
  if (!keyword) return null;
  for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
    const p = path.join(BROLL_DIR, `${keyword}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  const directPath = path.resolve(BROLL_DIR, keyword);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) return directPath;
  return null;
}

/**
 * Generate a placeholder video clip asynchronously (non-blocking).
 */
async function generatePlaceholder(keyword: string, durationSeconds: number): Promise<string> {
  if (!fs.existsSync(BROLL_DIR)) fs.mkdirSync(BROLL_DIR, { recursive: true });
  const duration = Math.max(1, Math.round(durationSeconds * 10) / 10);
  const outPath = path.join(BROLL_DIR, `placeholder_${keyword}_${duration}s.mp4`);
  if (fs.existsSync(outPath)) return outPath;

  try {
    await execFileAsync(FFMPEG, [
      "-y", "-f", "lavfi", "-i", "color=c=0x1a1a1a:s=1080x1920:r=30",
      "-t", String(duration), "-pix_fmt", "yuv420p", "-c:v", "libx264",
      outPath,
    ], { timeout: 30_000 });
  } catch (err) {
    try { fs.unlinkSync(outPath); } catch { /* nothing partial to clean up */ }
    logger.error({ keyword, error: (err as Error).message }, "FFmpeg placeholder generation failed");
    throw new Error(`Failed to generate placeholder clip for keyword '${keyword}': ${(err as Error).message}`);
  }
  return outPath;
}

// Resolves a scene's b-roll from the local library or a generated placeholder.
async function resolveLocalAsset(scene: Scene): Promise<string> {
  const visualAsset = (scene as any).visualAsset;
  if (visualAsset) {
    const matched = findLocalAsset(visualAsset);
    if (matched) return matched;
  }
  if (scene.brollAssetPath && fs.existsSync(scene.brollAssetPath)) {
    return scene.brollAssetPath;
  }

  // Check if any word in visualCue or text matches an existing asset in BROLL_DIR
  try {
    const files = fs.readdirSync(BROLL_DIR);
    const combined = `${scene.visualCue} ${scene.text}`.toLowerCase();
    for (const f of files) {
      if (f.startsWith("placeholder_")) continue;
      const base = path.basename(f, path.extname(f)).toLowerCase();
      if (base.length >= 4 && combined.includes(base)) {
        return path.join(BROLL_DIR, f);
      }
    }
  } catch {}

  const keyword = extractKeyword(scene.text, scene.visualCue);
  return findLocalAsset(keyword) ?? await generatePlaceholder(keyword, scene.durationEstimate);
}

export class AssetMatcherAgent {
  // Sync path (legacy pipeline + non-stock styles): local library or placeholder.
  // Now async to support non-blocking ffmpeg.
  async matchSceneAssets(scenes: Scene[]): Promise<Scene[]> {
    return mapWithConcurrency(scenes, 3, async (scene) => {
      if (scene.brollAssetPath && fs.existsSync(scene.brollAssetPath)) return scene;
      return { ...scene, brollAssetPath: await resolveLocalAsset(scene) };
    }, false);
  }

  // Stock-footage style: fetch a real Pexels clip per scene keyword, falling
  // back to the local library / placeholder when Pexels is unavailable or has
  // no match. Now uses bounded concurrency instead of sequential for...of.
  async matchSceneAssetsWithStock(
    scenes: Scene[],
    stockKeywords: Record<number, string>,
    stockDir: string,
    draftId?: string
  ): Promise<Scene[]> {
    return mapWithConcurrency(scenes, 3, async (scene) => {
      if (scene.brollAssetPath && fs.existsSync(scene.brollAssetPath)) {
        return scene;
      }
      // Explicit visual asset (e.g. blueprint / uploaded diagram) always takes priority
      const visualAsset = (scene as any).visualAsset;
      if (visualAsset) {
        const local = findLocalAsset(visualAsset);
        if (local) return { ...scene, brollAssetPath: local };
      }

      const localCandidate = await resolveLocalAsset(scene);
      if (localCandidate && !path.basename(localCandidate).startsWith("placeholder_")) {
        return { ...scene, brollAssetPath: localCandidate };
      }

      const keyword = stockKeywords[scene.sceneId] ?? extractKeyword(scene.text, scene.visualCue);
      const sceneContext = [scene.visualCue, scene.text].filter(Boolean).join(" — ").slice(0, 300);
      const clip = await fetchStockClip(keyword, stockDir, sceneContext, draftId);
      return { ...scene, brollAssetPath: clip ?? localCandidate };
    }, false);
  }
}
