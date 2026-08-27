import fs from "fs";
import path from "path";
import { fetchStockPhoto } from "./pexels";
import { generateSceneImage } from "./imageGen";
import { probeMedia, probeShotStats } from "./mediaProbe";
import { planSceneSourcing, sourcingSummary, type ImageSource } from "../pipeline/imageSourcing";
import { buildPhotoStory, type Beat, type SourceImage, type Timing } from "../pipeline/photoStory";
import { wordsFromCharacterAlignment, type CaptionWord } from "../pipeline/captions";
import { planShotMatchOps, type ShotStats } from "../pipeline/shotMatch";
import type { Op } from "../pipeline/timeline";
import type { AssetRecord } from "../pipeline/provenance";
import { distillBuildLessons, type BuildObservation } from "../pipeline/lessons";
import { recordLessonsOnce } from "../pipeline/agentMemory";
import { maxZoomFor } from "../pipeline/photoStory";

// The impure half of the photo story: acquiring pictures and measuring things.
//
// Everything that DECIDES lives in pipeline/ and is pure — sourcing policy,
// shot planning, shot matching. This module only fetches, generates, probes and
// hands the results to those. Keeping the split means the rules can be tested
// without an API key and this can be read as plumbing.

export interface SceneBrief {
  sceneId: number;
  /** Spoken line for this scene, burned in as a caption. */
  caption?: string;
  /** Short concrete search phrase, from the script's `visual.asset`. */
  keyword: string;
  /** Everything known about the scene — visual intent plus narration. */
  text: string;
}

export interface BuildOptions {
  scenes: SceneBrief[];
  /** Full research or script text, for the document-level sensitivity gate. */
  documentText: string;
  imageSource: ImageSource;
  outputDir: string;
  canvas: { width: number; height: number };
  safeAreaInset: number;
  loop: false | "seamless";
  /** Per-scene narration audio, in scene order. Absent entries fall back to fixed timing. */
  audioPaths?: Array<string | undefined>;
  /** Per-scene ElevenLabs character alignment, for word-level caption timing. */
  alignments?: Array<{ characters: string[]; starts: number[]; ends: number[] } | undefined>;
  secondsPerImage?: number;
  seed?: number;
  /**
   * Stock photo ids this build must NOT return.
   *
   * The critic's repair loop is the reason this exists: when a picture is
   * rejected for showing the wrong subject, re-running the same search would
   * rank the same photo first and hand back the exact image that just failed.
   * Excluding it is what makes a second attempt an attempt rather than a retry.
   */
  excludeImageIds?: number[];
  /**
   * Local image files this build must not reuse — the generated-image half of
   * the same problem, where there is no stock id to exclude.
   */
  excludeFiles?: string[];
  /** Charges every generated image in this build to the draft that asked for it. */
  draftId?: string;
}

export interface BuildResult {
  ops: Op[];
  /** One line per scene, safe to show a user. */
  report: string[];
  warnings: string[];
  totalSeconds: number;
  counts: { stock: number; generated: number; failed: number; graded: number };
  /** Rules written to agent memory by this build. Usually empty. */
  lessons: string[];
  /**
   * Where every picture came from. The pipeline already knew all of this and
   * printed it to a progress line before throwing it away.
   */
  assets: AssetRecord[];
}

/**
 * Beats measured from the narration audio that actually exists.
 *
 * The script's own `visual.timestamp` values are the model's ESTIMATE of how
 * long each line takes; the rendered MP3 is how long it takes. Using the
 * estimate would drift a picture out from under its own sentence, which is the
 * single most obvious way a photo story looks wrong.
 */
function beatsFromAudio(audioPaths: Array<string | undefined>): Beat[] | null {
  const beats: Beat[] = [];
  let cursor = 0;
  for (const p of audioPaths) {
    if (!p || !fs.existsSync(p)) return null;
    const d = probeMedia(p).durationSeconds;
    if (!(d > 0)) return null;
    beats.push({ start: cursor, end: cursor + d });
    cursor += d;
  }
  return beats.length ? beats : null;
}

export async function buildPhotoStoryForDraft(opts: BuildOptions): Promise<BuildResult> {
  const dir = path.resolve(opts.outputDir);
  fs.mkdirSync(dir, { recursive: true });

  const routing = planSceneSourcing(
    opts.scenes.map((s) => ({ sceneId: s.sceneId, text: s.text })),
    opts.imageSource,
    opts.documentText
  );
  const gate = sourcingSummary(routing);

  const report: string[] = [];
  const warnings: string[] = [];
  const counts = { stock: 0, generated: 0, failed: 0, graded: 0 };
  const assets: AssetRecord[] = [];
  // What this build noticed a MODEL get wrong. Deterministic outcomes — the
  // sensitivity gate, a cache hit — are not observations; they are the code
  // working, and recording them would be writing down our own configuration.
  const observations: BuildObservation[] = [];
  if (gate.gated > 0) {
    report.push(
      `${gate.gated} of ${gate.total} scenes routed away from stock (${gate.domains.join(", ")}) — ` +
      `stock libraries rank on uploader-written tags, so there is no ground truth for those subjects.`
    );
  }

  const aspect = opts.canvas.height > opts.canvas.width ? "portrait" : opts.canvas.width > opts.canvas.height ? "landscape" : "square";
  const takenIds = new Set<number>(opts.excludeImageIds ?? []);
  const bannedFiles = new Set((opts.excludeFiles ?? []).map((f) => path.resolve(f)));
  const images: Array<SourceImage | null> = [];

  for (const scene of opts.scenes) {
    const route = routing.find((r) => r.sceneId === scene.sceneId)!;
    let file: string | null = null;
    let how = "";

    // An empty keyword means the scene named nothing photographable — a
    // presenter reaction, or a label made only of production vocabulary.
    // Searching for it would return a confident, unrelated photograph.
    if (route.source === "pexels" && scene.keyword.trim().length === 0) {
      observations.push({ kind: "unsearchable_asset_label", subject: scene.text.slice(0, 60) });
    }

    if (route.source === "pexels" && scene.keyword.trim().length > 0) {
      const photo = await fetchStockPhoto(scene.keyword, dir, {
        sceneContext: scene.text,
        excludeIds: takenIds,
        orientation: aspect,
        draftId: opts.draftId,
      });
      if (photo) {
        takenIds.add(photo.id);
        file = photo.localPath;
        how = `stock — "${photo.alt.slice(0, 50)}" by ${photo.photographer}`;
        counts.stock++;
        assets.push({
          role: `scene ${scene.sceneId}`,
          file: path.basename(photo.localPath),
          origin: {
            kind: "stock", provider: "pexels", id: photo.id,
            photographer: photo.photographer, sourceUrl: photo.sourceUrl,
            description: photo.alt,
          },
        });
      } else {
        // The ranker rejected every candidate, which is a routing decision and
        // not an error: nothing in the library shows this subject, so generate.
        how = "stock rejected, generated instead";
        observations.push({ kind: "stock_rejected", subject: scene.keyword });
      }
    }

    if (!file && route.source !== "upload") {
      file = await generateSceneImage(scene.text, { aspect, draftId: opts.draftId });
      if (file) {
        how = how || "generated";
        counts.generated++;
        assets.push({
          role: `scene ${scene.sceneId}`,
          file: path.basename(file),
          origin: {
            kind: "generated", provider: "gemini",
            model: "gemini-2.5-flash-image", prompt: scene.text.slice(0, 200),
          },
        });
      }
    }

    // A file the caller banned counts as not sourced at all. Checked here
    // rather than at each source so a cache hit cannot slip a rejected picture
    // back in through the generated path.
    if (file && bannedFiles.has(path.resolve(file))) {
      file = null;
      how = "";
    }

    if (!file) {
      counts.failed++;
      observations.push({ kind: "generation_failed", subject: scene.keyword || scene.text.slice(0, 60) });
      warnings.push(`scene ${scene.sceneId}: no image could be sourced or generated`);
      images.push(null);
      report.push(`scene ${scene.sceneId} "${scene.keyword}" — FAILED`);
      continue;
    }

    const m = probeMedia(file);
    // Only for images WE generated. A stock photo being small is the library's
    // doing and nothing a prompt can change.
    if (counts.generated > 0 && how.includes("generated") &&
        maxZoomFor({ path: file, width: m.width, height: m.height }, opts.canvas) <= 1.02) {
      observations.push({ kind: "undersized_generation", subject: `${m.width}x${m.height}` });
    }
    images.push({ path: file, width: m.width, height: m.height });
    report.push(`scene ${scene.sceneId} "${scene.keyword}" — ${how} (${m.width}x${m.height})`);
  }

  // A failed scene is dropped rather than substituted. A placeholder would look
  // like a rendering fault to the viewer; a shorter film reads as intentional.
  const usable = images.filter((i): i is SourceImage => i !== null);
  const usableIdx = images.map((i, k) => (i ? k : -1)).filter((k) => k >= 0);
  if (usable.length === 0) {
    return { ops: [], report, warnings: [...warnings, "no usable images"], totalSeconds: 0, counts, lessons: [], assets };
  }

  // Timing: real audio when it exists, fixed otherwise.
  const measured = opts.audioPaths ? beatsFromAudio(usableIdx.map((k) => opts.audioPaths![k])) : null;
  const timing: Timing = measured
    ? { kind: "narration", beats: measured }
    : { kind: "fixed", secondsPerImage: opts.secondsPerImage ?? 3 };
  report.push(
    measured
      ? `timing from ${measured.length} narration clips`
      : `timing fixed at ${opts.secondsPerImage ?? 3}s per image`
  );

  // Captions, attached to the segments the plan produced. Word timings when the
  // TTS returned an alignment; otherwise the line simply holds for the shot,
  // which is still far better than the nothing this path used to render.
  const captionFor = (k: number): { text: string; words?: CaptionWord[] } | undefined => {
    const scene = opts.scenes[k];
    const text = (scene?.caption ?? "").trim();
    if (!text) return undefined;
    const a = opts.alignments?.[k];
    if (!a || a.characters.length === 0) return { text };
    return { text, words: wordsFromCharacterAlignment(a.characters, a.starts, a.ends) };
  };

  const plan = buildPhotoStory({
    images: usable,
    canvas: opts.canvas,
    safeAreaInset: opts.safeAreaInset,
    timing,
    loop: opts.loop,
    seed: opts.seed,
  });
  warnings.push(...plan.warnings);

  // The planner is pure and knows nothing about narration, so captions are
  // attached to the segments it produced. Index k walks the USABLE images, which
  // is the same order the plan's shots are in — a scene whose image failed was
  // dropped from both, so the two stay aligned.
  let captioned = 0;
  let voiced = 0;
  plan.ops.forEach((op) => {
    if (op.op !== "insert" || op.segment.kind !== "image") return;
    const shotIndex = plan.shots.findIndex((sh) => sh.segmentId === op.segment.id);
    if (shotIndex < 0) return;

    // The narration for this shot. Without it the chunk is rendered silent and
    // the finished photo story has music but no voice.
    const audio = opts.audioPaths?.[usableIdx[shotIndex]];
    if (audio && fs.existsSync(audio)) {
      (op.segment as { audioPath?: string }).audioPath = audio;
      voiced++;
    }

    const cap = captionFor(usableIdx[shotIndex]);
    if (!cap) return;
    (op.segment as { caption?: unknown }).caption = cap;
    captioned++;
  });
  if (voiced > 0) report.push(`${voiced} shot(s) carry narration`);
  if (captioned > 0) {
    report.push(`${captioned} shot(s) captioned${opts.alignments?.some(Boolean) ? " with word-level timing" : ""}`);
  }

  // Shot match last, over the images the plan actually kept, so the grade is
  // computed against the set that will really be cut together.
  const stats: ShotStats[] = plan.shots.map((s) => ({
    segmentId: s.segmentId,
    ...probeShotStats(s.path),
  }));
  const gradeOps = planShotMatchOps(stats);
  counts.graded = gradeOps.length;
  if (gradeOps.length) {
    report.push(`${gradeOps.length} of ${stats.length} shots colour-matched to the set`);
  }

  // Closing the loop. Four agents have been injecting getRelevantLessons() into
  // their prompts since before this existed, reading from a table nothing ever
  // wrote to.
  const lessons = recordLessonsOnce(distillBuildLessons(observations));
  if (lessons.length) {
    report.push(`learned ${lessons.length} rule(s) for future drafts`);
  }

  return {
    ops: [...plan.ops, ...gradeOps],
    report,
    warnings,
    totalSeconds: plan.totalSeconds,
    counts,
    lessons: lessons.map((l) => l.rule),
    assets,
  };
}
