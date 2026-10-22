import fs from "fs";
import path from "path";
import { z } from "zod";
import { spawnFfmpeg } from "../core/ffmpeg";
import { getGeminiClient, getModelName } from "../core/gemini";
import { logger } from "../core/logger";
import { checkSpend, recordGeminiUsage, ESTIMATE } from "../core/budgetGuard";
import {
  targetCropSize,
  computeCropPath,
  buildReframeFilter,
  sampleTimes,
  type SubjectSample,
  type CropKeyframe,
  type CropSize,
} from "../pipeline/reframe";
import { probeMedia, detectLetterbox, detectContentBox } from "./mediaProbe";

// ─────────────────────────────────────────────────────────────────────────────
// Auto-reframe execution. The crop MATH lives in pipeline/reframe.ts and is
// pure; this file only supplies subject positions and runs ffmpeg.
//
// Detection is pluggable on purpose: it is the expensive, model-dependent part,
// and the quality of the result is mostly decided by the smoothing rules around
// it rather than by the detector itself.
// ─────────────────────────────────────────────────────────────────────────────

export interface SubjectDetector {
  name: string;
  detect(srcPath: string, times: number[], srcWidth: number, srcHeight: number): Promise<SubjectSample[]>;
}

/**
 * Baseline: assume the subject is centred. Costs nothing, never wrong in a
 * jarring way, and for a locked-off talking-head shot it is genuinely correct.
 */
export const centerDetector: SubjectDetector = {
  name: "center",
  async detect(_srcPath, times, srcWidth) {
    return times.map((t) => ({ t, centerX: srcWidth / 2, confidence: 1 }));
  },
};

/** Extracts one frame as a JPEG. */
async function extractFrame(srcPath: string, t: number, outPath: string): Promise<void> {
  const dir = path.dirname(outPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  await spawnFfmpeg([
    "-y",
    // -ss before -i: keyframe seek, which is the difference between instant and
    // decoding the whole file for every sample.
    "-ss", t.toFixed(3),
    "-i", path.resolve(srcPath),
    "-frames:v", "1",
    "-vf", "scale=640:-2",
    "-q:v", "5",
    outPath,
  ]);
}

const VisionResultSchema = z.object({
  /** Subject centre on X, as a 0-1 fraction of frame width. */
  centerX: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
});

/**
 * Asks Gemini where the main subject is, on sampled frames.
 *
 * Frames are batched into ONE request rather than one call per frame — a
 * 60-second clip at 0.5s intervals is 120 frames, and 120 round trips would be
 * both slow and needlessly expensive.
 *
 * NOTE: this path has not been exercised against the live API. The prompt and
 * schema are right in shape, but treat the first real run as the validation.
 */
export function geminiVisionDetector(batchSize = 12): SubjectDetector {
  return {
    name: "gemini-vision",
    async detect(srcPath, times, srcWidth, _srcHeight) {
      const workDir = path.join(path.dirname(srcPath), ".reframe_frames");
      const out: SubjectSample[] = [];
      // The whole job's cost, checked once up front. The per-batch checks below
      // swallow a refusal into a centre fallback, which would otherwise run a
      // job the cap cannot afford one batch at a time.
      checkSpend("vision.reframe.job", undefined, ESTIMATE.vision(times.length));

      for (let i = 0; i < times.length; i += batchSize) {
        const batch = times.slice(i, i + batchSize);
        const parts: unknown[] = [];

        for (const t of batch) {
          const framePath = path.join(workDir, `f_${t.toFixed(3)}.jpg`);
          try {
            await extractFrame(srcPath, t, framePath);
            parts.push({
              inlineData: {
                mimeType: "image/jpeg",
                data: fs.readFileSync(framePath).toString("base64"),
              },
            });
          } catch (err) {
            logger.warn({ t, error: (err as Error).message }, "Frame extraction failed for reframe");
            parts.push(null);
          }
        }

        const usable = batch.filter((_, idx) => parts[idx] !== null);
        const imageParts = parts.filter((p) => p !== null);
        if (imageParts.length === 0) continue;

        try {
          checkSpend("vision.reframe", undefined, ESTIMATE.vision(imageParts.length));
          const response = await getGeminiClient().models.generateContent({
            model: getModelName(),
            contents: [{
              role: "user",
              parts: [
                {
                  text: `For each image in order, locate the main subject a viewer would watch — ` +
                    `the speaking person, or the dominant moving object if nobody is speaking. ` +
                    `Report its horizontal centre as a fraction of frame width (0 = left edge, ` +
                    `1 = right edge), plus your confidence 0-1. ` +
                    `If no clear subject is present, report centerX 0.5 with LOW confidence — ` +
                    `do not guess a position you cannot see.\n` +
                    `Return {"frames":[{"centerX":number,"confidence":number}, ...]} with exactly ` +
                    `${imageParts.length} entries, in image order.`,
                },
                ...(imageParts as object[]),
              ],
            }],
            config: { responseMimeType: "application/json" },
          });
          recordGeminiUsage(getModelName(), response.usageMetadata, "videoRenderer", "reframe_subject");

          const parsed = JSON.parse(response.text ?? "{}") as { frames?: unknown[] };
          (parsed.frames ?? []).forEach((raw, idx) => {
            const ok = VisionResultSchema.safeParse(raw);
            if (!ok.success || idx >= usable.length) return;
            out.push({
              t: usable[idx],
              centerX: ok.data.centerX * srcWidth,
              confidence: ok.data.confidence,
            });
          });
        } catch (err) {
          logger.warn(
            { error: (err as Error).message, batchStart: batch[0] },
            "Vision batch failed — those frames fall back to centre"
          );
        }
      }

      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
      return out;
    },
  };
}

export type ReframeMode = "crop" | "fit-blur";

export interface ReframeOptions {
  targetAspect?: number;
  targetSize?: CropSize;
  sampleIntervalSeconds?: number;
  detector?: SubjectDetector;
  /**
   * Strip baked-in black bars before reframing. On by default: keeping them
   * wastes a fifth of a vertical frame on black and misleads subject tracking.
   */
  stripLetterbox?: boolean;
  /**
   * "crop" tracks the subject and throws away everything outside the window —
   * right for a person, wrong for anything where the edges carry meaning.
   * "fit-blur" keeps the ENTIRE frame and fills the gaps with a blurred,
   * scaled copy of itself. It is the standard treatment for landscape footage
   * with text or wide action, because cropping would destroy the content.
   */
  mode?: ReframeMode;
  signal?: AbortSignal;
}

export interface ReframeResult {
  outputPath: string;
  keyframes: CropKeyframe[];
  cropSize: CropSize;
  detector: string;
  sampleCount: number;
}

/** Reframes a clip to a new aspect ratio, tracking the subject. */
export async function reframeVideo(
  srcPath: string,
  outputPath: string,
  opts: ReframeOptions = {}
): Promise<ReframeResult> {
  const info = probeMedia(srcPath);
  if (!info.width || !info.height) throw new Error(`reframe: no video stream in ${srcPath}`);

  const targetAspect = opts.targetAspect ?? 9 / 16;
  const target = opts.targetSize ?? { width: 1080, height: 1920 };
  const detector = opts.detector ?? centerDetector;
  const mode = opts.mode ?? "crop";

  // Baked-in bars are removed first, so every later step measures real picture.
  // detectContentBox is preferred over cropdetect because a burned-in watermark
  // inside the bars fools cropdetect into keeping them. Falls back if it cannot
  // reach a conclusion.
  const letterbox = (opts.stripLetterbox ?? true)
    ? (await detectContentBox(srcPath, { durationSeconds: info.durationSeconds, signal: opts.signal }))
      ?? (await detectLetterbox(srcPath, { durationSeconds: info.durationSeconds, signal: opts.signal }))
    : null;

  // Everything downstream works in DE-LETTERBOXED coordinates. Sizing the crop
  // against the raw frame would budget for bars that are about to be removed,
  // and the subject tracker would be aiming at the wrong picture area.
  const pictureWidth = letterbox?.width ?? info.width;
  const pictureHeight = letterbox?.height ?? info.height;
  const crop = targetCropSize(pictureWidth, pictureHeight, targetAspect);
  const deletterbox = letterbox
    ? `crop=${letterbox.width}:${letterbox.height}:${letterbox.x}:${letterbox.y},`
    : "";
  if (letterbox) {
    logger.info(
      { from: `${info.width}x${info.height}`, to: `${letterbox.width}x${letterbox.height}` },
      "Stripping baked-in letterbox before reframe"
    );
  }

  if (mode === "fit-blur") {
    // Background: fill the target, blur it heavily, darken it so it reads as a
    // backdrop rather than competing with the real picture. Foreground: the
    // whole source, fitted inside, centred.
    const filter =
      `[0:v]${deletterbox}split=2[bg][fg];` +
      `[bg]scale=${target.width}:${target.height}:force_original_aspect_ratio=increase,` +
      `crop=${target.width}:${target.height},boxblur=42:2,eq=brightness=-0.18[bgb];` +
      `[fg]scale=${target.width}:${target.height}:force_original_aspect_ratio=decrease[fgs];` +
      `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1[v]`;

    const dir2 = path.dirname(outputPath);
    if (!fs.existsSync(dir2)) fs.mkdirSync(dir2, { recursive: true });
    await spawnFfmpeg([
      "-y", "-i", path.resolve(srcPath),
      "-filter_complex", filter,
      "-map", "[v]",
      ...(info.hasAudio ? ["-map", "0:a?"] : []),
      "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-pix_fmt", "yuv420p",
      ...(info.hasAudio ? ["-c:a", "copy"] : []),
      outputPath,
    ], opts.signal);

    logger.info({ mode, target: `${target.width}x${target.height}` }, "Reframe complete (fit-blur)");
    return { outputPath, keyframes: [], cropSize: crop, detector: "fit-blur", sampleCount: 0 };
  }

  const times = sampleTimes(info.durationSeconds, opts.sampleIntervalSeconds ?? 0.5);
  const samples = await detector.detect(srcPath, times, pictureWidth, pictureHeight);
  const keyframes = computeCropPath(samples, { srcWidth: pictureWidth, cropWidth: crop.width });

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  await spawnFfmpeg([
    "-y", "-i", path.resolve(srcPath),
    "-vf", deletterbox + buildReframeFilter(keyframes, crop, target),
    "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-pix_fmt", "yuv420p",
    "-c:a", "copy",
    outputPath,
  ], opts.signal);

  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error("reframe produced an empty file");
  }

  logger.info(
    { detector: detector.name, keyframes: keyframes.length, crop: `${crop.width}x${crop.height}` },
    "Reframe complete"
  );

  return {
    outputPath,
    keyframes,
    cropSize: crop,
    detector: detector.name,
    sampleCount: samples.length,
  };
}
