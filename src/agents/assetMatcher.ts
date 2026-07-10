import fs from "fs";
import path from "path";
import { execSync } from "child_process";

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
  for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
    const p = path.join(BROLL_DIR, `${keyword}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function generatePlaceholder(keyword: string, durationSeconds: number): string {
  if (!fs.existsSync(BROLL_DIR)) fs.mkdirSync(BROLL_DIR, { recursive: true });
  const duration = Math.max(1, Math.round(durationSeconds * 10) / 10);
  const outPath = path.join(BROLL_DIR, `placeholder_${keyword}_${duration}s.mp4`);
  if (fs.existsSync(outPath)) return outPath;
  execSync(
    `"${FFMPEG}" -y -f lavfi -i "color=c=0x1a1a1a:s=1080x1920:r=30" -t ${duration} -pix_fmt yuv420p -c:v libx264 "${outPath}"`,
    { stdio: "pipe" }
  );
  return outPath;
}

export class AssetMatcherAgent {
  matchSceneAssets(scenes: Scene[]): Scene[] {
    return scenes.map((scene) => {
      if (scene.brollAssetPath && fs.existsSync(scene.brollAssetPath)) return scene;
      const keyword = extractKeyword(scene.text, scene.visualCue);
      const local   = findLocalAsset(keyword);
      const asset   = local ?? generatePlaceholder(keyword, scene.durationEstimate);
      return { ...scene, brollAssetPath: asset };
    });
  }
}
