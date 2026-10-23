import fs from "fs";
import path from "path";
import { GoogleGenAI } from "@google/genai";
import { extractVisionFrames } from "../services/visionFrames";
import { assess, type CritiqueResult, type Finding, type FindingKind } from "../pipeline/critique";
import { extractJson } from "../core/extractJson";
import { logger } from "../core/logger";
import { recordGeminiUsage } from "../core/budgetGuard";
import { getModelName } from "../core/gemini";

// The agent that looks at the finished video.
//
// Everything upstream judges by proxy: the stock ranker reads uploader-written
// alt text, the shot matcher reads luma and chroma averages, the planner reads
// pixel dimensions. All three reported success on a render containing a Pikachu
// figure sold as a gaming-cafe storefront, because none of them can see.
//
// This looks at the actual frames. That is the whole reason it can catch what
// the others cannot, and it is also why it is expensive and rate-limited.

let ai: GoogleGenAI | null = null;
function client(): GoogleGenAI {
  if (!ai) ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return ai;
}

// Same model as every other call: whatever getModelName() resolves to.
const VISION_MODEL = getModelName();

export interface ShotContext {
  segmentId: string;
  startSeconds: number;
  endSeconds: number;
  /** What this shot was supposed to be about. */
  intent: string;
}

export interface CritiqueOptions {
  /** Draft the vision call is charged to. */
  draftId?: string;
  /** Cap on frames examined. Each one costs tokens. */
  maxFrames?: number;
  /**
   * True when the video is assembled from stills with no on-camera presenter.
   *
   * This matters more than it looks. Run against a dual-host script the critic
   * blocked all eight frames, every one for "wrong_subject", with observations
   * like "Kamal is not visible" and "the person differs from Anurag in other
   * frames" — because the scripted visual intent describes HOSTS ON CAMERA and
   * a photo story has none. Every finding was literally true and none was
   * actionable.
   */
  noPresenters?: boolean;
  signal?: AbortSignal;
}

export interface VideoCritiqueReport extends CritiqueResult {
  framesExamined: number;
  estimatedTokens: number;
  /** What examining every sampled frame at full size would have cost. */
  naiveEstimatedTokens: number;
}

/** Which shot was on screen at time t. */
function shotAt(shots: ShotContext[], t: number): ShotContext | undefined {
  // The LAST shot that has started by t.
  //
  // This was a window test with a 0.05s tolerance on both ends, which made
  // adjacent windows overlap by a tenth of a second — and .find() returns the
  // first match, so every frame sampled at the top of a shot was judged against
  // the PREVIOUS shot's intent. Live, that reported the kitchen photograph as
  // failing to be a tray of food, and the gaming-cafe photograph as failing to
  // be server racks: two of four blocking findings were the bug, not the video.
  //
  // Searching backwards needs no end tolerance at all, so no two shots can
  // claim the same instant.
  for (let i = shots.length - 1; i >= 0; i--) {
    if (t >= shots[i].startSeconds - 0.001) return shots[i];
  }
  return shots[0];
}

/**
 * One finding per shot per kind, keeping the most confident.
 *
 * A shot held for three seconds contributes several sampled frames, so without
 * this the same problem is reported once per frame — three identical lines
 * about the same picture, which reads as three problems.
 */
function dedupe(findings: Finding[]): Finding[] {
  const best = new Map<string, Finding>();
  for (const f of findings) {
    const key = `${f.segmentId ?? f.atSeconds}|${f.kind}`;
    const prev = best.get(key);
    if (!prev || f.confidence > prev.confidence) best.set(key, f);
  }
  return [...best.values()];
}

const KINDS: FindingKind[] = [
  "wrong_subject",
  "subject_cropped",
  "low_resolution",
  "unwanted_text",
  "tonal_mismatch",
];

/**
 * Strips staging direction out of a scene's visual intent.
 *
 * The intent is written for a presenter shoot — "Kamal explains, gesturing at a
 * rising graph". Handed to a critic reviewing photographs, the absence of Kamal
 * reads as the picture being wrong. What survives here is the SUBJECT, which is
 * the only part a still can be judged against.
 */
export function subjectOnly(intent: string, hostNames: string[]): string {
  const hosts = new Set(hostNames.filter(Boolean).map((h) => h.toLowerCase()));
  // Word-stem matching rather than a built regex: host names arrive from the
  // environment, and a metacharacter in one would either throw or quietly match
  // the wrong thing.
  const STAGING = ["gestur", "smil", "nod", "point", "explain", "react", "camera"];

  const kept = intent.split(/\s+/).filter((w) => {
    const bare = w.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
    if (!bare) return false;
    if (hosts.has(bare)) return false;
    return !STAGING.some((stem) => bare.startsWith(stem));
  });

  return kept.join(" ").replace(/\s+([,.;:])/g, "$1").replace(/^[\s,;:-]+/, "").trim();
}

function buildPrompt(
  labelled: Array<{ index: number; t: number; intent: string }>,
  noPresenters: boolean
): string {
  const list = labelled
    .map((f) => `  ${f.index}: at ${f.t.toFixed(1)}s — this shot is meant to show: ${f.intent || "(no stated intent)"}`)
    .join("\n");

  const staging = noPresenters
    ? `
This video is built from still photographs. There are NO presenters and no
recurring cast. Do not report that a named person is missing, that someone is
not performing a described action, or that the person differs between frames —
none of that applies here. Judge only whether each picture shows the SUBJECT.
`
    : "";

  return `You are reviewing frames from a finished short video, one image per entry below, in order.
${staging}
${list}

For EACH image, judge only what you can see. Report a problem only where one is
plainly visible — this review runs on every render, so inventing minor faults
makes it useless and it will be ignored.

The only problems worth reporting:
- wrong_subject: the picture shows a different THING from what the shot is meant
  to be about. This is the most important one, and also the easiest to overuse.
  Judge the subject, not the adjectives: if the shot wants "server racks with
  blinking lights" and the picture shows server racks without obvious lights,
  that is the right subject and NOT a finding. Report it only when the picture
  is of something else.
- subject_cropped: a person or the main object is cut off by the frame edge in a
  way that looks like a mistake.
- low_resolution: visibly soft, blocky or upscaled.
- unwanted_text: a watermark, stock-library mark, caption or logo baked into the
  picture. Text that is plainly part of the real scene — a shop sign, a screen —
  is NOT this.
- tonal_mismatch: the colour or brightness reads as belonging to a different
  video from the frames around it.

Return ONLY this JSON:
{"findings":[{"index":number,"kind":"one of ${KINDS.join("|")}","confidence":number,"observation":"one short sentence"}]}

confidence is 0-1 and means how sure you are the problem is really there.
Return {"findings":[]} if the frames look right. That is a normal answer.`;
}

/**
 * Looks at a rendered video and reports what is wrong with it.
 *
 * Frames are chosen by `extractVisionFrames`, which keeps the visually
 * distinctive ones and drops near-duplicates — a photo story holds each picture
 * for seconds, so sampling on a timer would spend most of the budget looking at
 * the same shot repeatedly.
 *
 * Returns a clean report rather than throwing when the model is unavailable. A
 * critic is an extra pair of eyes; losing it must not fail a render that
 * otherwise succeeded.
 */
export async function critiqueVideo(
  videoPath: string,
  shots: ShotContext[],
  opts: CritiqueOptions = {}
): Promise<VideoCritiqueReport> {
  const maxFrames = opts.maxFrames ?? 10;
  const workDir = path.join(path.dirname(path.resolve(videoPath)), ".critique_frames");

  let extracted;
  try {
    extracted = await extractVisionFrames(videoPath, workDir, { signal: opts.signal });
  } catch (err) {
    logger.warn({ error: (err as Error).message }, "critic: frame extraction failed");
    return { ...assess([]), framesExamined: 0, estimatedTokens: 0, naiveEstimatedTokens: 0 };
  }

  // Evenly spread across the film rather than taking the first N, or a busy
  // opening would consume the whole budget and the ending would go unseen.
  const all = extracted.frames;
  const step = Math.max(1, Math.ceil(all.length / maxFrames));
  const frames = all.filter((_, i) => i % step === 0).slice(0, maxFrames);

  if (frames.length === 0) {
    return { ...assess([]), framesExamined: 0, estimatedTokens: 0, naiveEstimatedTokens: extracted.naiveEstimatedTokens };
  }

  const labelled = frames.map((f, i) => ({
    index: i,
    t: f.t,
    intent: shotAt(shots, f.t)?.intent ?? "",
  }));

  const parts: unknown[] = [{ text: buildPrompt(labelled, opts.noPresenters ?? false) }];
  for (const f of frames) {
    parts.push({
      inlineData: { mimeType: "image/jpeg", data: fs.readFileSync(f.path).toString("base64") },
    });
  }

  let raw: Finding[] = [];
  try {
    const res = await client().models.generateContent({
      model: VISION_MODEL,
      contents: [{ role: "user", parts: parts as never }],
    });
    recordGeminiUsage(VISION_MODEL, res.usageMetadata, "videoRenderer", "video_critique", opts.draftId);
    const parsed = extractJson<{ findings?: Array<Record<string, unknown>> }>(res.text ?? "");
    for (const f of parsed?.findings ?? []) {
      const kind = String(f.kind) as FindingKind;
      if (!KINDS.includes(kind)) continue;
      const idx = Number(f.index);
      const frame = frames[idx];
      if (!frame) continue;
      raw.push({
        kind,
        segmentId: shotAt(shots, frame.t)?.segmentId,
        atSeconds: Number(frame.t.toFixed(2)),
        // A missing confidence is treated as low, not as certain. The floor
        // then discards it, which is the safe direction for a field the model
        // may simply have omitted.
        confidence: Number.isFinite(Number(f.confidence)) ? Number(f.confidence) : 0.3,
        observation: String(f.observation ?? "").slice(0, 200),
      });
    }
  } catch (err) {
    logger.warn({ error: (err as Error).message }, "critic: vision call failed");
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* scratch */ }
  }

  return {
    ...assess(dedupe(raw)),
    framesExamined: frames.length,
    estimatedTokens: frames.reduce((s, f) => s + f.estimatedTokens, 0),
    naiveEstimatedTokens: extracted.naiveEstimatedTokens,
  };
}
