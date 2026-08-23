import fs from "fs";
import path from "path";
import { fetchStockPhoto } from "./pexels";
import { generateSceneImage } from "./imageGen";
import { probeMedia, probeShotStats } from "./mediaProbe";
import { planSceneSourcing, sourcingSummary, type ImageSource } from "../pipeline/imageSourcing";
import { buildPhotoStory, type Beat, type SourceImage, type Timing } from "../pipeline/photoStory";
import { planShotMatchOps, type ShotStats } from "../pipeline/shotMatch";
import type { Op } from "../pipeline/timeline";

// The impure half of the photo story: acquiring pictures and measuring things.
//
// Everything that DECIDES lives in pipeline/ and is pure — sourcing policy,
// shot planning, shot matching. This module only fetches, generates, probes and
// hands the results to those. Keeping the split means the rules can be tested
// without an API key and this can be read as plumbing.

export interface SceneBrief {
  sceneId: number;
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
  secondsPerImage?: number;
  seed?: number;
}

export interface BuildResult {
  ops: Op[];
  /** One line per scene, safe to show a user. */
  report: string[];
  warnings: string[];
  totalSeconds: number;
  counts: { stock: number; generated: number; failed: number; graded: number };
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
  if (gate.gated > 0) {
    report.push(
      `${gate.gated} of ${gate.total} scenes routed away from stock (${gate.domains.join(", ")}) — ` +
      `stock libraries rank on uploader-written tags, so there is no ground truth for those subjects.`
    );
  }

  const aspect = opts.canvas.height > opts.canvas.width ? "portrait" : opts.canvas.width > opts.canvas.height ? "landscape" : "square";
  const takenIds = new Set<number>();
  const images: Array<SourceImage | null> = [];

  for (const scene of opts.scenes) {
    const route = routing.find((r) => r.sceneId === scene.sceneId)!;
    let file: string | null = null;
    let how = "";

    // An empty keyword means the scene named nothing photographable — a
    // presenter reaction, or a label made only of production vocabulary.
    // Searching for it would return a confident, unrelated photograph.
    if (route.source === "pexels" && scene.keyword.trim().length > 0) {
      const photo = await fetchStockPhoto(scene.keyword, dir, {
        sceneContext: scene.text,
        excludeIds: takenIds,
        orientation: aspect,
      });
      if (photo) {
        takenIds.add(photo.id);
        file = photo.localPath;
        how = `stock — "${photo.alt.slice(0, 50)}" by ${photo.photographer}`;
        counts.stock++;
      } else {
        // The ranker rejected every candidate, which is a routing decision and
        // not an error: nothing in the library shows this subject, so generate.
        how = "stock rejected, generated instead";
      }
    }

    if (!file && route.source !== "upload") {
      file = await generateSceneImage(scene.text, { aspect });
      if (file) {
        how = how || "generated";
        counts.generated++;
      }
    }

    if (!file) {
      counts.failed++;
      warnings.push(`scene ${scene.sceneId}: no image could be sourced or generated`);
      images.push(null);
      report.push(`scene ${scene.sceneId} "${scene.keyword}" — FAILED`);
      continue;
    }

    const m = probeMedia(file);
    images.push({ path: file, width: m.width, height: m.height });
    report.push(`scene ${scene.sceneId} "${scene.keyword}" — ${how} (${m.width}x${m.height})`);
  }

  // A failed scene is dropped rather than substituted. A placeholder would look
  // like a rendering fault to the viewer; a shorter film reads as intentional.
  const usable = images.filter((i): i is SourceImage => i !== null);
  const usableIdx = images.map((i, k) => (i ? k : -1)).filter((k) => k >= 0);
  if (usable.length === 0) {
    return { ops: [], report, warnings: [...warnings, "no usable images"], totalSeconds: 0, counts };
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

  const plan = buildPhotoStory({
    images: usable,
    canvas: opts.canvas,
    safeAreaInset: opts.safeAreaInset,
    timing,
    loop: opts.loop,
    seed: opts.seed,
  });
  warnings.push(...plan.warnings);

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

  return {
    ops: [...plan.ops, ...gradeOps],
    report,
    warnings,
    totalSeconds: plan.totalSeconds,
    counts,
  };
}
