import fs from "fs";
import path from "path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { GoogleGenAI } from "@google/genai";
import { probeMedia } from "./mediaProbe";
import { spend, checkSpend, recordGeminiUsage, billedOutputTokens, ESTIMATE, type MeterRow, type GeminiUsage } from "../core/budgetGuard";
import { getModelName } from "../core/gemini";
import { logger } from "../core/logger";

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
  sceneContext: string,
  draftId?: string
): Promise<number> {
  if (descriptions.length <= 1) return 0;
  try {
    const list = descriptions.map((d, i) => `${i}: ${d}`).join("\n");
    checkSpend("pexels.pickVideo", draftId, ESTIMATE.llm(2000));
    const response = await genai().models.generateContent({
      model: getModelName(),
      contents: `A short-form video scene needs a background stock clip.
Scene intent: "${sceneContext}"
Search keyword used: "${keyword}"

Candidate clips (index: description):
${list}

Reply with ONLY the single index number (0-${descriptions.length - 1}) of the clip whose content best matches the scene intent. Just the number, nothing else.`,
    });
    recordGeminiUsage(getModelName(), response.usageMetadata, "videoRenderer", "pexels.pickVideo", draftId);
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
export async function fetchStockClip(keyword: string, destDir: string, sceneContext?: string, draftId?: string): Promise<string | null> {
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
      logger.error({ status: res.status, body: (await res.text()).slice(0, 500) }, "Pexels video search failed");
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
      chosenIdx = await pickMostRelevant(descriptions, keyword, sceneContext, draftId);
      logger.info(`[PEXELS RELEVANCE] "${keyword}" → picked candidate ${chosenIdx}: "${descriptions[chosenIdx]}"`);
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
    logger.error({ error: (err as Error).message }, "Pexels video fetch failed");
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

export interface PexelsPhoto {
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
export const NO_ACCEPTABLE_PHOTO = -1;

/**
 * Which rendition the RANKER looks at.
 *
 * Not `tiny`, and the reason is a measurement rather than a guess. Gemini bills
 * an image at a flat 258 tokens irrespective of its size — verified against the
 * API on real files:
 *
 *     280x186  -> 258      768x768   -> 258
 *     384x384  -> 258      1536x1536 -> 258
 *     640x427  -> 258      3000x2000 -> 258
 *
 * Two separate research reports asserted that going above 384px triggers
 * multi-tile billing and multiplies the cost several-fold. It does not. Since
 * resolution is free, the ranker gets a rendition it can actually judge from,
 * and only falls back to smaller ones if Pexels omits it.
 */
function pickRankingUrl(src: Record<string, string> | undefined): string | null {
  if (!src) return null;
  return src.large || src.medium || src.small || src.tiny || src.original || null;
}

/** Fetches one candidate as base64 for inline vision input. */
async function fetchInlineImage(url: string): Promise<{ mimeType: string; data: string } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return null;
    const mimeType = res.headers.get("content-type")?.split(";")[0] || "image/jpeg";
    return { mimeType, data: buf.toString("base64") };
  } catch {
    return null;
  }
}

/**
 * Judges ONE photograph, on the picture itself.
 *
 * Three deliberate choices, each answering a documented failure mode of vision
 * models asked to choose between images:
 *
 *   ONE AT A TIME. Presenting fifteen images in a single prompt produces
 *   position bias — proprietary models attend to the first and last few and
 *   largely ignore the middle, so a photo's index affects its chances more than
 *   its content does. Scoring images independently removes inter-image
 *   attention entirely. It costs the same: billing is per image, not per call.
 *
 *   YES/NO, NEVER "WHICH". "Which of these shows X?" presupposes that one of
 *   them does, and a model under that framing will find a justification for
 *   whatever it is shown. Asking about a single image in isolation leaves "no"
 *   available as an ordinary answer.
 *
 *   ASK FIRST WHETHER THERE IS ANYTHING TO PHOTOGRAPH. Some shots are about a
 *   mechanism with no physical form — a fee structure, an algorithm deciding
 *   something, a retention curve. Stock libraries are full of decoys for these
 *   (binary code on a face, a stopwatch over a banknote), and a ranker with no
 *   explicit branch for "nothing here is photographable" takes the decoy every
 *   time: measured 0/3 on such scenes before this branch existed, 3/3 after.
 *
 *   REASON NEGATIVELY, BUT ABOUT THE RIGHT THING. Asking a model to explain how
 *   an image matches makes the explanation an anchor: having written the
 *   justification, it must then agree with itself. So it states what is WRONG
 *   first. The earlier version asked what was MISSING, which reads as a
 *   checklist: against the shot "gaming cafes earn more from food than from PC
 *   rental" it rejected six of six real gaming-cafe photographs, every one for
 *   "no food visible". The claim is about revenue; no photograph shows revenue.
 *   Asking what makes it the WRONG PLACE restores the venue test the prompt
 *   states, and the same six candidates then scored 6/6 against human judgement.
 *
 * No confidence score is requested. A model's self-reported certainty tracks
 * its fluency rather than its correctness, and thresholding on it would add a
 * number that looks like rigour and is not.
 */
async function judgePhoto(
  image: { mimeType: string; data: string },
  keyword: string,
  sceneContext: string
): Promise<PhotoVerdict> {
  const response = await genai().models.generateContent({
    model: getModelName(),
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: image },
          {
            text: `You are deciding whether a stock photograph can be used as the picture for one
shot of a short video.

The shot is about: "${sceneContext}"
Search term that produced this photo: "${keyword}"

Work through two questions in order.

QUESTION 1 — Does this shot have a photographable subject at all?

  Some shots are about a PLACE, an OBJECT or an ACTIVITY: a gaming cafe, a
  solar farm, someone paying at a counter. Those can be photographed.

  Other shots NAME NO PHYSICAL THING AT ALL. They are about a mechanism: a fee structure, an
  algorithm deciding something, a retention curve, a licensing arrangement, a
  margin shrinking. Those CANNOT be photographed. Nothing in a stock library
  depicts them. Stock libraries are full of decoys for these — binary code
  projected on a face, a hand holding a stopwatch over a banknote, a glowing
  network graphic. Those are visual cliches for "technology" or "money", not
  pictures of the thing.

  DECIDE IT THIS WAY, and only this way: does the shot NAME or plainly imply a
  physical place, object or activity? If it does, THAT is the subject — even
  when the claim being made about it is abstract. "PC rental margins at gaming
  cafes are shrinking" names gaming cafes, so gaming cafes are the subject. Do
  not classify a shot as unphotographable merely because it discusses money,
  costs or trends.

  Only when the shot names no physical thing at all — "credit scores are set by
  algorithms", "the first three seconds decide retention" — is there nothing to
  photograph. Then answer REJECT immediately, whatever the photo shows: a wrong
  picture is worse than none, because the caller can generate a purpose-made
  image instead.

QUESTION 2 — If it does have a photographable subject, is this that subject?

  Ask: could this photograph plausibly have been taken AT the place, or OF the
  things, this shot is about?

  - Do NOT check whether the photo contains every noun in the description.
    Shots often state an abstract CLAIM about a place — revenue, trends, costs.
    A photograph of that place is the correct picture for a claim about it.
  - DO reject a photo of a different, similar-sounding place. Neighbouring
    subjects are not the subject.

Worked examples, all from real runs of this pipeline:

  Shot: "gaming cafes earn more from food than from PC rental"
  Photo: rows of gaming PCs in a neon-lit cafe, no food visible
  -> ACCEPT. It is the venue the claim is about. Food need not be in frame.

  Shot: "gaming cafes earn more from food than from PC rental"
  Photo: a chess set on a table in a quiet daytime cafe
  -> REJECT. A board-game cafe is a different venue from a PC gaming cafe.

  Shot: "food sales outpace PC rental as a gaming cafe's profit engine"
  Photo: instant noodles cup with chopsticks
  -> ACCEPT. The claim is abstract, but that food is sold in that venue.

  Shot: "tournament organisers rent the floor and take a cut of entry fees"
  Photo: a crowd watching a big screen at an esports event
  -> ACCEPT. Right place, right activity.

  Shot: "PC rental margins shrunk from licensing fees, making the model unsustainable"
  Photo: a row of gaming PCs in a dim cafe
  -> ACCEPT. The claim is about money, but it names gaming cafes and this is one.

  Shot: "publishers deduct a licensing fee for every hour played"
  Photo: a neon shop sign listing business opening hours
  -> REJECT. No photographable subject. Shares the word "hours" and nothing else.

  Shot: "credit scores are decided by black-box algorithms"
  Photo: a woman with green binary code projected across her face
  -> REJECT. No photographable subject. A cliche for "digital", not the thing.

  Shot: "a customer checks in at an unstaffed kiosk inside a gaming cafe"
  Photo: hand using an airport self-service kiosk, SWISS branding
  -> REJECT. Right object, unmistakably wrong place.

Answer in exactly three lines:
SUBJECT: <the photographable subject of this shot, or "none - abstract mechanism">
WRONG: <what makes this the wrong picture, or "nothing">
VERDICT: <ACCEPT or REJECT>`,
          },
        ],
      },
    ],
  });

  return { accepted: /VERDICT:\s*ACCEPT/i.test(response.text ?? ""), usage: response.usageMetadata };
}

type PhotoVerdict = { accepted: boolean; usage?: GeminiUsage };

/** Ledger rows for the summed token usage of several judgePhoto calls. */
function judgeRows(verdicts: PhotoVerdict[]): MeterRow[] {
  const rows: MeterRow[] = [];
  const input = verdicts.reduce((n, v) => n + (v.usage?.promptTokenCount ?? 0), 0);
  const output = verdicts.reduce((n, v) => n + billedOutputTokens(v.usage), 0);
  const base = { agentName: "videoRenderer", provider: "gemini", action: "pexels.rankPhotos" } as const;
  if (input) rows.push({ ...base, modelOrAction: `${getModelName()}:input`, unitsUsed: input, unitType: "input_tokens" });
  if (output) rows.push({ ...base, modelOrAction: `${getModelName()}:output`, unitsUsed: output, unitType: "output_tokens" });
  return rows;
}



/**
 * Ranks candidates ON THE PHOTOGRAPHS, and may reject all of them.
 *
 * This read `alt` text until it didn't: fifteen captions typed by whoever
 * uploaded the file, with the pictures never opened. A generic portrait
 * captioned "young woman using computer" is a flawless textual match for a
 * scene about gaming-cafe economics and an obviously wrong picture, and the
 * ranker had no way to know — it was reasoning correctly about the wrong
 * input. Alt text on stock libraries is written for search placement rather
 * than for description, so no amount of prompt work rescues it.
 *
 * Candidates are judged in parallel, one call each; see judgePhoto for why they
 * are not batched. The first ACCEPT in Pexels' own relevance order wins, so a
 * tie is broken by the library's ranking rather than by ours.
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
  sceneContext: string,
  draftId?: string
): Promise<number> {
  if (photos.length <= 1) return 0;

  // Alt-text ranking is the DEFAULT because it is what measured best.
  //
  // Looking at every candidate photograph is the obviously better idea and the
  // benchmark did not support it. Precision@1 on twelve held-out scenes never
  // used for tuning:
  //
  //     alt-text  9/12      visual  8/12      McNemar p = 1.0
  //
  // The visual ranker wins exactly one category and loses two. On shots whose
  // subject is not in any stock library — interest rates, licence terms, churn
  // — it correctly refuses all fifteen candidates (6/6 across both sets) where
  // alt text confidently returns gold coins on orange card, an NDA form with
  // Scrabble tiles, and a balloon printed with a percent sign (0/6). But it
  // also refused photographs of a classroom, a pharmacy, a petrol pump and a
  // wheat field, because it keeps deciding by how abstract the SENTENCE reads
  // rather than whether a physical thing is named.
  //
  // A cheap text gate on the keyword was the obvious fix and measured 0/6 — it
  // called every abstract term photographable — so it is not here.
  //
  // STOCK_RANKER=visual switches over. Left as a flag rather than deleted
  // because the category it fixes is the one that looks worst in a finished
  // video, and because the benchmark to settle it now exists.
  if (process.env.STOCK_RANKER === "visual") {
    const visual = await rankByImage(photos, keyword, sceneContext, draftId);
    if (visual !== RANKER_UNAVAILABLE) return visual;
  }

  return rankByAltText(photos, keyword, sceneContext, draftId);
}

/** Neither ranker could run at all — distinct from "looked and rejected all". */
export const RANKER_UNAVAILABLE = -2;

/**
 * The visual ranker. Exported so the evaluation harness can measure it against
 * the alt-text ranker on identical candidates; production goes via rankPhotos.
 *
 * Returns RANKER_UNAVAILABLE when not one candidate image could be fetched.
 */
export async function rankByImage(
  photos: PexelsPhoto[],
  keyword: string,
  sceneContext: string,
  draftId?: string
): Promise<number> {
  const images = await Promise.all(
    photos.map((p) => {
      const url = pickRankingUrl(p.src);
      return url ? fetchInlineImage(url) : Promise.resolve(null);
    })
  );
  if (!images.some(Boolean)) return RANKER_UNAVAILABLE;

  const usable = images.filter(Boolean).length;
  const verdicts = await spend("vision.rankPhotos", draftId, ESTIMATE.rankPhotos(usable), () =>
    Promise.all(
      images.map((img) =>
        img
          ? judgePhoto(img, keyword, sceneContext).catch((): PhotoVerdict => ({ accepted: false }))
          : Promise.resolve<PhotoVerdict>({ accepted: false })
      )
    ),
    judgeRows
  );
  const accepted = verdicts.findIndex((v) => v.accepted);
  // Every candidate seen and rejected is a real answer, not a failure — the
  // subject is not in the library and generation is the better route.
  return accepted !== -1 ? accepted : NO_ACCEPTABLE_PHOTO;
}

/**
 * The ranker this replaced: reads the uploader-written `alt` and never opens
 * the image. Kept as the fallback when images cannot be fetched, and exported
 * so the harness can measure exactly how much the change is worth.
 */
export async function rankByAltText(
  photos: PexelsPhoto[],
  keyword: string,
  sceneContext: string,
  draftId?: string
): Promise<number> {
  const described = photos
    .map((p, i) => `${i}: ${p.alt?.trim() || "(no description)"}`)
    .join("\n");
  try {
    checkSpend("pexels.rankAltText", draftId, ESTIMATE.llm(2000));
    const response = await genai().models.generateContent({
      model: getModelName(),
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
    recordGeminiUsage(getModelName(), response.usageMetadata, "videoRenderer", "pexels.rankAltText", draftId);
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
  opts?: {
    sceneContext?: string;
    excludeIds?: Set<number>;
    orientation?: "portrait" | "landscape" | "square";
    /** Charges the visual ranking to this draft. */
    draftId?: string;
  }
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
      logger.error({ status: res.status, body: (await res.text()).slice(0, 500) }, "Pexels photo search failed");
      return null;
    }
    const data = (await res.json()) as { photos?: PexelsPhoto[] };
    const candidates = (data.photos ?? []).filter((p) => !exclude.has(p.id));
    if (candidates.length === 0) return null;

    const idx = opts?.sceneContext
      ? await rankPhotos(candidates, keyword, opts.sceneContext, opts.draftId)
      : 0;

    // The ranker looked at every candidate and none of them show the subject.
    // Returning null hands the scene to generation, which is the correct and
    // much cheaper outcome than shipping a confidently wrong photograph.
    if (idx === NO_ACCEPTABLE_PHOTO) {
      logger.info(`[PEXELS PHOTO] "${keyword}" -> rejected all ${candidates.length} candidates`);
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
    logger.info(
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
    logger.error({ error: (err as Error).message }, "Pexels photo fetch failed");
    return null;
  }
}
