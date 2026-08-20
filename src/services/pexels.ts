import fs from "fs";
import path from "path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { GoogleGenAI } from "@google/genai";

const PEXELS_SEARCH = "https://api.pexels.com/videos/search";

// Lazy Gemini client (reads GEMINI_API_KEY after dotenv) — same lazy pattern
// imageGen.ts uses. Used only to rank stock-clip candidates by relevance.
let ai: GoogleGenAI | null = null;
function genai(): GoogleGenAI {
  if (!ai) ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return ai;
}

// Pexels video results carry no title/description, but the page `url` slug
// describes the clip (e.g. .../video/woman-typing-on-a-laptop-123/). Turn that
// slug into a human phrase we can rank against the scene's visual intent.
function slugPhrase(url: string): string {
  const m = /\/video\/([a-z0-9-]+?)-\d+\/?$/i.exec(url) || /\/video\/([a-z0-9-]+)\/?$/i.exec(url);
  return m ? m[1].replace(/-/g, " ") : url;
}

// Uses one cheap Gemini call to pick the candidate whose content best matches
// the scene's visual intent. Returns 0 (first result — the old behavior) on any
// failure or when there's nothing to disambiguate.
async function pickMostRelevant(
  descriptions: string[],
  keyword: string,
  sceneContext: string
): Promise<number> {
  if (descriptions.length <= 1) return 0;
  try {
    const list = descriptions.map((d, i) => `${i}: ${d}`).join("\n");
    const response = await genai().models.generateContent({
      model: "gemini-2.5-flash",
      contents: `A short-form video scene needs a background stock clip.
Scene intent: "${sceneContext}"
Search keyword used: "${keyword}"

Candidate clips (index: description):
${list}

Reply with ONLY the single index number (0-${descriptions.length - 1}) of the clip whose content best matches the scene intent. Just the number, nothing else.`,
    });
    const n = parseInt((response.text ?? "").replace(/[^0-9]/g, "").slice(0, 2), 10);
    return Number.isInteger(n) && n >= 0 && n < descriptions.length ? n : 0;
  } catch {
    return 0;
  }
}

// Picks the portrait (or closest) mp4 rendition nearest to 1080x1920 without
// going wildly oversized, so downloads stay reasonable but fill a 9:16 frame.
function pickBestFile(
  files: { link: string; width: number; height: number; file_type: string }[]
): string | null {
  const mp4s = files.filter((f) => f.file_type === "video/mp4" && f.link);
  if (mp4s.length === 0) return null;
  const portrait = mp4s.filter((f) => f.height >= f.width);
  const pool = portrait.length > 0 ? portrait : mp4s;
  // Prefer the smallest rendition whose height is >= 1280, else the tallest.
  const bigEnough = pool.filter((f) => f.height >= 1280).sort((a, b) => a.height - b.height);
  const chosen = bigEnough[0] ?? pool.sort((a, b) => b.height - a.height)[0];
  return chosen?.link ?? null;
}

// Searches Pexels for a clip matching `keyword` and downloads it into destDir,
// returning the local path (cached by keyword). Returns null on any failure or
// when PEXELS_API_KEY is unset, so callers can fall back to a placeholder.
//
// When `sceneContext` (the scene's visual intent) is provided, this fetches
// several candidates and picks the most RELEVANT one via a cheap Gemini rank,
// instead of blindly taking Pexels' first result for the keyword — the first
// result is often only loosely on-topic. Falls back to the first candidate if
// ranking is unavailable.
export async function fetchStockClip(keyword: string, destDir: string, sceneContext?: string): Promise<string | null> {
  const apiKey = process.env.PEXELS_API_KEY;
  if (!apiKey) return null;

  const safe = keyword.replace(/[^a-z0-9]+/gi, "_").toLowerCase() || "abstract";
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, `pexels_${safe}.mp4`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest;

  try {
    const perPage = sceneContext ? 5 : 1;
    const url = `${PEXELS_SEARCH}?query=${encodeURIComponent(keyword)}&per_page=${perPage}&orientation=portrait`;
    const res = await fetch(url, { headers: { Authorization: apiKey } });
    if (!res.ok) {
      console.error("[PEXELS SEARCH ERROR]:", res.status, await res.text());
      return null;
    }
    const data = (await res.json()) as {
      videos?: { url?: string; video_files: { link: string; width: number; height: number; file_type: string }[] }[];
    };
    const videos = data.videos ?? [];
    if (videos.length === 0) return null;

    // Rank by relevance when we have scene context + more than one candidate.
    let chosenIdx = 0;
    if (sceneContext && videos.length > 1) {
      const descriptions = videos.map((v) => slugPhrase(v.url ?? keyword));
      chosenIdx = await pickMostRelevant(descriptions, keyword, sceneContext);
      console.log(`[PEXELS RELEVANCE] "${keyword}" → picked candidate ${chosenIdx}: "${descriptions[chosenIdx]}"`);
    }

    const link = pickBestFile(videos[chosenIdx].video_files) ?? pickBestFile(videos[0].video_files);
    if (!link) return null;

    const dl = await fetch(link);
    if (!dl.ok || !dl.body) return null;
    await streamPipeline(
      Readable.fromWeb(dl.body as import("node:stream/web").ReadableStream<Uint8Array>),
      fs.createWriteStream(dest)
    );
    return fs.existsSync(dest) && fs.statSync(dest).size > 0 ? dest : null;
  } catch (err) {
    console.error("[PEXELS FETCH ERROR]:", (err as Error).message);
    return null;
  }
}
