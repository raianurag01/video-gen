import fs from "fs";
import path from "path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { GoogleGenAI } from "@google/genai";
import { probeMedia } from "./mediaProbe";

const PEXELS_SEARCH = "https://api.pexels.com/videos/search";
const PEXELS_PHOTO_SEARCH = "https://api.pexels.com/v1/search";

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


// ─────────────────────────────────────────────────────────────────────────────
// Photos.
//
// Same API key, different endpoint — and a better one to rank against. A Pexels
// VIDEO carries no description at all, which is why fetchStockClip above has to
// reverse-engineer a phrase out of the page URL slug. A Pexels PHOTO carries a
// real `alt`, so relevance ranking here reads what the image actually shows
// instead of guessing from a URL.
//
// Stills also suit the photo-story planner better than clips: a stock clip
// arrives with someone else's camera move, pacing and cut points baked in, and
// the planner exists precisely to make those decisions itself.
// ─────────────────────────────────────────────────────────────────────────────

export interface StockPhoto {
  /** Pexels photo id. The dedupe key — two scenes must never land the same one. */
  id: number;
  localPath: string;
  width: number;
  height: number;
  alt: string;
  photographer: string;
  sourceUrl: string;
}

interface PexelsPhoto {
  id: number;
  width: number;
  height: number;
  url: string;
  alt?: string;
  photographer?: string;
  src?: Record<string, string>;
}

/**
 * Which rendition to download.
 *
 * `original`, deliberately. The first guess here was `large2x` on the reasoning
 * that it is "~1920px on the long edge" — it is not. Pexels fits large2x inside
 * a 1880x1300 box, so a portrait photograph comes back 867x1300 however large
 * the original was. Every photo the pipeline pulled was therefore too small for
 * a 1080x1920 frame, and the planner correctly refused to move the camera on
 * any of them.
 *
 * Originals are a few MB of JPEG, not the tens of MB the earlier comment
 * feared, and the headroom is the whole point: a still that cannot be pushed
 * cannot be given a Ken Burns move at all.
 */
function pickPhotoUrl(src: Record<string, string> | undefined): string | null {
  if (!src) return null;
  return src.original || src.large2x || src.large || src.medium || null;
}

/** Ranker verdict. -1 means "none of these are right" — see rankPhotos. */
const NO_ACCEPTABLE_PHOTO = -1;

/**
 * Ranks candidates on their real `alt` descriptions, and may reject all of them.
 *
 * The rejection path is the important half, and it was missing. Forced to
 * return an index, the ranker picks the best of a bad set — observed live, the
 * keyword "self service kiosk" returned fifteen airport check-in machines and
 * the ranker dutifully chose one, putting SWISS airline branding into a video
 * about gaming cafes. It was not wrong about which was best; there simply is no
 * gaming-cafe kiosk in the library.
 *
 * No amount of ranking rescues a keyword whose subject does not exist in stock,
 * so the model is given an explicit way to say so and the caller falls back to
 * generation. The bar is deliberately stated as subject match rather than
 * "close enough", because "close enough" is what produced the airport kiosk.
 *
 * Returns 0 (Pexels' own top hit) on a transport or parse FAILURE, which is
 * different from a rejection: a broken call should degrade to "probably fine",
 * not silently escalate every scene into paid image generation.
 */
async function rankPhotos(
  photos: PexelsPhoto[],
  keyword: string,
  sceneContext: string
): Promise<number> {
  if (photos.length <= 1) return 0;
  const described = photos
    .map((p, i) => `${i}: ${p.alt?.trim() || "(no description)"}`)
    .join("\n");
  try {
    const response = await genai().models.generateContent({
      model: "gemini-2.5-flash",
      contents: `A short-form video scene needs a still photograph.
Scene intent: "${sceneContext}"
Search keyword used: "${keyword}"

Candidate photos (index: description):
${described}

Scene intents are usually abstract claims, and no photograph shows a claim. So
apply one test to each candidate:

  Could this photograph have been taken AT the place, or OF the things, this
  scene is about?

Worked examples, all from real runs of this exact pipeline:

  Scene: "food sales outpace PC rental as a gaming cafe's main profit engine"
  Candidate: "instant noodles cup with chopsticks"
  -> ACCEPT. The claim is abstract, but that food is sold in that venue.

  Scene: "a customer checks in at an unstaffed kiosk inside a gaming cafe"
  Candidate: "hand using an airport self-service kiosk, SWISS branding"
  -> REJECT. Right object, unmistakably wrong place.

  Scene: "the system logs out under-19s when curfew hours begin"
  Candidate: "police officer standing by a patrol car at night"
  -> REJECT. Shares the idea of enforcement, belongs to a different world.

  Scene: "publishers deduct a licensing fee per hour played"
  Candidate: "woman at home reviewing household bills with a calculator"
  -> REJECT. Shares the word "bill", different domain entirely.

Abstract, technical and business-process subjects frequently have NO honest
stock photograph. NONE is the expected answer there, not a failure — a wrong
picture is worse than none, and the caller has a better fallback.

Reply with ONLY one of:
- the index number (0-${photos.length - 1}) of a photo that passes the test
- the word NONE

Nothing else.`,
    });
    const raw = (response.text ?? "").trim();
    if (/none/i.test(raw)) return NO_ACCEPTABLE_PHOTO;
    const n = parseInt(raw.replace(/[^0-9]/g, "").slice(0, 2), 10);
    return Number.isInteger(n) && n >= 0 && n < photos.length ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Searches Pexels for a still matching `keyword` and downloads it.
 *
 * `excludeIds` is not optional in spirit. The keyword extractor is asked to keep
 * keywords unique across scenes, but that is a soft instruction to a model —
 * two scenes about the same subject will produce the same query and land the
 * same photograph, and a photo-story that shows one picture twice reads as
 * broken. Callers must thread the ids they have already taken.
 *
 * Returns null on any failure so callers can fall back to generation.
 */
export async function fetchStockPhoto(
  keyword: string,
  destDir: string,
  opts?: { sceneContext?: string; excludeIds?: Set<number>; orientation?: "portrait" | "landscape" | "square" }
): Promise<StockPhoto | null> {
  const apiKey = process.env.PEXELS_API_KEY;
  if (!apiKey) return null;

  const exclude = opts?.excludeIds ?? new Set<number>();
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  try {
    // Over-fetch: some candidates will already be taken by earlier scenes, and
    // asking for exactly one guarantees a collision on the second scene that
    // shares a subject.
    const orientation = opts?.orientation ?? "portrait";
    const url = `${PEXELS_PHOTO_SEARCH}?query=${encodeURIComponent(keyword)}&per_page=15&orientation=${orientation}`;
    const res = await fetch(url, { headers: { Authorization: apiKey } });
    if (!res.ok) {
      console.error("[PEXELS PHOTO SEARCH ERROR]:", res.status, await res.text());
      return null;
    }
    const data = (await res.json()) as { photos?: PexelsPhoto[] };
    const candidates = (data.photos ?? []).filter((p) => !exclude.has(p.id));
    if (candidates.length === 0) return null;

    const idx = opts?.sceneContext
      ? await rankPhotos(candidates, keyword, opts.sceneContext)
      : 0;

    // The ranker looked at every candidate and none of them show the subject.
    // Returning null hands the scene to generation, which is the correct and
    // much cheaper outcome than shipping a confidently wrong photograph.
    if (idx === NO_ACCEPTABLE_PHOTO) {
      console.log(`[PEXELS PHOTO] "${keyword}" -> rejected all ${candidates.length} candidates`);
      return null;
    }

    const chosen = candidates[idx] ?? candidates[0];
    const link = pickPhotoUrl(chosen.src);
    if (!link) return null;

    // Named by photo id, not by keyword: the id is what makes the file unique
    // and what the dedupe set is keyed on, and two different keywords can
    // legitimately resolve to the same photograph.
    const dest = path.join(destDir, `pexels_${chosen.id}.jpg`);
    if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
      const dl = await fetch(link);
      if (!dl.ok || !dl.body) return null;
      await streamPipeline(
        Readable.fromWeb(dl.body as import("node:stream/web").ReadableStream<Uint8Array>),
        fs.createWriteStream(dest)
      );
      if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) return null;
    }

    // Measured off the FILE, not taken from the API. Those disagree whenever a
    // scaled rendition is downloaded, and reporting the original's dimensions
    // for a smaller file tells the planner it has headroom it does not have —
    // which is exactly how six 867x1300 downloads were mistaken for 4000px
    // sources.
    const actual = probeMedia(dest);
    console.log(
      `[PEXELS PHOTO] "${keyword}" -> #${chosen.id} ${actual.width}x${actual.height} ` +
      `"${chosen.alt?.slice(0, 60) ?? ""}"`
    );
    return {
      id: chosen.id,
      localPath: dest,
      width: actual.width || chosen.width,
      height: actual.height || chosen.height,
      alt: chosen.alt ?? "",
      photographer: chosen.photographer ?? "",
      sourceUrl: chosen.url,
    };
  } catch (err) {
    console.error("[PEXELS PHOTO FETCH ERROR]:", (err as Error).message);
    return null;
  }
}
