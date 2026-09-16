import fs from "fs";
import path from "path";
import { withBrowser } from "../core/browserPool";
import { z } from "zod";
import { validateVideoLayout } from "../test/layoutValidator";
import { overlaySoundEffects, computeSfxEvents } from "./soundEffects";
import type { CanvasSize, QualityPreset } from "../pipeline/styleSpec";
import { FFMPEG, spawnFfmpeg, spawnFfmpegPiped, probeMediaDuration as probeDuration, probeVideoStreamDuration } from "../core/ffmpeg";
import { extractSourceSegment, renderImageSegment, normalizeChunk, applyFfmpegEffects } from "./segmentRenderer";
import { partitionPlan, type RenderUnit } from "../pipeline/timelineCompiler";
import type { ImageSegment, SourceSegment } from "../pipeline/timeline";
import { logger } from "../core/logger";

export interface NarratedLine {
  sceneId: number;
  ssml: string;
  plainText: string;
  pace: "slow" | "medium" | "fast";
  emphasis: string[];
}

export interface NarrationOutput {
  style: string;
  lines: NarratedLine[];
  totalEstimatedSeconds: number;
}

export interface RenderPreset {
  width: number;
  height: number;
  ffmpegPreset: string;
  crf: number;
  /** Canonical output framerate. Every chunk joining a concat must share it. */
  fps: number;
}

// width/height/ffmpeg encode settings per (canvas size, quality preset)
// combination. The 9:16/hq entry intentionally matches the values this file
// hardcoded before render options were wired up, so any caller that omits a
// preset (the legacy CLI pipeline, mock mode) keeps identical output.
const RENDER_PRESETS: Record<CanvasSize, Record<QualityPreset, RenderPreset>> = {
  "9:16": {
    fast: { width: 720, height: 1280, ffmpegPreset: "veryfast", crf: 28, fps: 30 },
    hq:   { width: 1080, height: 1920, ffmpegPreset: "fast", crf: 23, fps: 30 },
  },
  "16:9": {
    fast: { width: 1280, height: 720, ffmpegPreset: "veryfast", crf: 28, fps: 30 },
    hq:   { width: 1920, height: 1080, ffmpegPreset: "fast", crf: 23, fps: 30 },
  },
};

export const DEFAULT_RENDER_PRESET: RenderPreset = RENDER_PRESETS["9:16"].hq;

/**
 * Whether a chunk must be rendered on the frame-locked path.
 *
 * Compositing a source clip REQUIRES it. The legacy recordVideo path captures
 * the page as it plays and never seeks the <video>, so the clip stays pinned on
 * its first frame while the overlays animate correctly over the top. That looks
 * like a real edit and passes duration and size checks, which is exactly why it
 * has to be decided here rather than left to an env var someone forgets to set.
 *
 * Default is now ON. recordVideo captures at whatever rate it manages (measured
 * at 25fps for a 30fps request) and starts the clock at page load rather than at
 * `canplaythrough`, which is the audio/video drift at its root. Frame-lock is
 * deterministic, faster than real time, and verified byte-identical across runs
 * on all three stages. `STAGE_FRAME_LOCK=0` reinstates the old path for a
 * side-by-side comparison; it is scheduled for removal.
 */
export function shouldFrameLock(opts: { envFlag?: string; hasSourceComposite: boolean }): boolean {
  return opts.envFlag !== "0" || opts.hasSourceComposite;
}

export function resolveRenderPreset(size?: CanvasSize, preset?: QualityPreset): RenderPreset {
  return RENDER_PRESETS[size ?? "9:16"]?.[preset ?? "hq"] ?? DEFAULT_RENDER_PRESET;
}

const SceneSchema = z.object({
  sceneId: z.number(),
  text: z.string(),
  visualCue: z.string(),
  durationEstimate: z.number(),
  actionMarker: z.enum(["zoom_in", "zoom_out", "none"]),
  speakerId: z.enum(["host_A", "host_B"]).optional(),
  brollAssetPath: z.string().optional(),
  // Pre-rendered per-scene lip-synced clip (Sync.so output) for the active
  // speaker — when present alongside brollAssetPath, the scene is composited
  // as a circular PiP overlay instead of going through the Playwright stage.
  hostVideoPath: z.string().optional(),
  // Per-style plan data the whiteboard/typography stages read for this scene.
  whiteboardCards: z.array(z.object({ keyword: z.string(), text: z.string() })).optional(),
  typographyEmphasis: z.array(z.string()).optional(),
  // How this scene enters from the PREVIOUS one — mirrors the script's
  // visual.transition. Meaningless on the first scene (nothing precedes it).
  transitionIn: z.enum(["cut", "smash_cut", "wipe", "dissolve", "ping"]).optional(),
});

export type Scene = z.infer<typeof SceneSchema>;

export interface RendererOptions {
  avatarPath?: string;
}

export interface RenderResult {
  outputFile: string;
  durationSeconds: number;
  sceneCount: number;
}

const HTML_PATH = path.resolve(__dirname, "../web/index.html");

const MIN_CHUNK_BYTES = 10 * 1024;

// Blend length for a scripted dissolve/wipe on the legacy scene path.
const TRANSITION_DURATION = 0.5;  // seconds — scripted dissolve/wipe blend length
const HARD_CUT_DURATION = 0.04;   // seconds — near-zero blend for cut/smash_cut/ping boundaries

// Subtitle layout degrade-and-retry tuning — see preflightSubtitleLayout().
const MAX_SHRINK_ATTEMPTS = 3;
const SHRINK_FACTOR       = 0.85;
const MIN_SUBTITLE_PX     = 30;

function assertChunkOutput(outputPath: string, ffmpegStderr = ""): void {
  const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
  if (size === 0) {
    logger.error({ stderr: ffmpegStderr }, "ffmpeg scene encode failed");
    throw new Error("FFmpeg generated an empty 0-byte video container.");
  }
  if (size < MIN_CHUNK_BYTES) {
    logger.error({ stderr: ffmpegStderr }, "ffmpeg scene output too small");
    throw new Error(`FFmpeg chunk '${outputPath}' is suspiciously small (${size} bytes) — halting.`);
  }
}




/**
 * Builds the filter graph for a split edit (J/L cuts): video concatenates in
 * order while each segment's audio is placed independently at
 * `segmentStart + audioOffset`, then mixed.
 *
 * Pure and exported so the graph — the part that is actually easy to get subtly
 * wrong — is unit-testable without invoking ffmpeg.
 *
 * amix runs with normalize=0 on purpose: normalising attenuates wherever tracks
 * overlap, and overlap at the seam is exactly what a split edit IS. A limiter
 * catches the resulting peaks instead.
 */
/**
 * One graph for BOTH crossfades and split-edit audio offsets.
 *
 * These used to be mutually exclusive paths, and the comment claiming a split
 * edit "takes precedence" was documenting a silent quality loss: a timeline
 * carrying a J-cut and a dissolve rendered the J-cut and dropped the dissolve
 * with no warning. They are not competing features — a scene can plainly have
 * both — so they are compiled together.
 *
 * Video: chained xfade, each one starting `overlap` before the running end, so
 * the total shortens by exactly the sum of the overlaps. That subtraction is
 * the same one `timelineDuration()` performs, which is what finally makes the
 * model and the file agree.
 *
 * Audio: each track is delayed to its own segment start and mixed, exactly as
 * the split-edit graph already did. Audio starts are computed against the
 * OVERLAPPED video timeline, or every track after the first dissolve would sit
 * late by the accumulated blend.
 *
 * `normalize=0` on the mix is deliberate and predates this: normalising ducks
 * both tracks precisely where the overlap lives, which is the one place a
 * crossfade must not dip.
 */
export function buildTransitionFilter(
  durations: number[],
  transitions: Array<{ type: string; duration: number } | null>,
  audioOffsets: number[],
  fps = 30
): { filter: string; totalSeconds: number } {
  const n = durations.length;
  const parts: string[] = [];

  const overlapAt = (i: number): number => {
    const t = transitions[i];
    if (!t || t.type === "cut") return 0;
    // Never let a blend eat more than 40% of either neighbour — the same bound
    // applyOps enforces, repeated here because this function is also reachable
    // from the legacy scene path, which has no schema behind it.
    return Math.max(0, Math.min(t.duration, durations[i] * 0.4, durations[i + 1] * 0.4));
  };

  const xfadeName = (type: string): string =>
    type === "wipe" ? "wiperight" : type === "fade_black" ? "fadeblack" : "dissolve";

  // ── Video ────────────────────────────────────────────────────────────────
  //
  // Every input is re-based before it reaches xfade. This is not defensive
  // boilerplate — without it the chain silently loses content. zoompan (which
  // is how ken_burns is rendered) emits frames whose presentation timestamps do
  // not start at zero on a common timebase, and xfade fed such a stream drops
  // everything before the offset: two 2.3s and 2.6s chunks produced 79 frames
  // where 146 were expected. settb pins a shared timebase, setpts re-bases each
  // stream to zero, and fps guarantees the frame counts the offsets assume.
  for (let i = 0; i < n; i++) {
    parts.push(`[${i}:v]settb=AVTB,setpts=PTS-STARTPTS,fps=${fps}[nv${i}]`);
  }

  let vLabel = "nv0";
  let cum = durations[0] ?? 0;
  const starts: number[] = [0];

  for (let i = 1; i < n; i++) {
    const ov = overlapAt(i - 1);
    // The blend actually applied — a cut still costs one frame, and recording 0
    // here would let the audio start a frame later than its picture on every
    // cut, a drift that accumulates through the video.
    const applied = ov <= 0.0005 ? 1 / fps : ov;
    starts.push(cum - applied);
    if (ov <= 0.0005) {
      // A hard cut is a CONCAT, not a very short crossfade.
      //
      // The first attempt faked it as a 1ms xfade so the chain could be uniform.
      // At 30fps that is three hundredths of a frame, and ffmpeg collapsed the
      // whole chain: a six-segment render reported 17.22s in the container while
      // the video stream held 109 frames — 3.6 seconds. Worse, the duration came
      // from the silent audio track, so every duration check passed.
      //
      // Pairwise concat takes two inputs and yields one, exactly like xfade, so
      // the chain stays uniform without inventing a blend that is shorter than a
      // frame.
      // ONE FRAME, not one millisecond and not a concat.
      //
      // 1ms was the first attempt: at 30fps that is three hundredths of a frame,
      // and ffmpeg collapsed the whole chain — a six-segment render reported
      // 17.22s in the container while the video stream held 109 frames. Worse,
      // the duration came from the silent audio track, so every check passed.
      //
      // Pairwise `concat` was the second attempt and ffmpeg rejects it mid-chain
      // (invalid argument) once xfade has changed the stream's timebase. A
      // single-frame fade keeps the chain uniformly xfade, is above the
      // sub-frame limit that broke the first attempt, and is invisible.
      const frame = 1 / fps;
      const out = `v${i}`;
      parts.push(
        `[${vLabel}][nv${i}]xfade=transition=fade:duration=${frame.toFixed(4)}:offset=${Math.max(0, cum - frame).toFixed(4)}[${out}]`
      );
      vLabel = out;
      cum = cum - frame + durations[i];
    } else {
      const out = `v${i}`;
      const t = transitions[i - 1]!;
      parts.push(
        `[${vLabel}][nv${i}]xfade=transition=${xfadeName(t.type)}:duration=${ov.toFixed(3)}:offset=${(cum - ov).toFixed(3)}[${out}]`
      );
      vLabel = out;
      cum = cum - ov + durations[i];
    }
  }

  // ── Audio ────────────────────────────────────────────────────────────────
  const labels: string[] = [];
  for (let i = 0; i < n; i++) {
    const startMs = Math.max(0, Math.round((starts[i] + (audioOffsets[i] ?? 0)) * 1000));
    parts.push(`[${i}:a]adelay=${startMs}|${startMs},aformat=channel_layouts=stereo[sa${i}]`);
    labels.push(`[sa${i}]`);
  }
  parts.push(
    `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest,alimiter=limit=0.95[aout]`
  );

  return { filter: `${parts.join(";")};[${vLabel}]null[vout]`, totalSeconds: cum };
}


export class VideoRenderer {
  private avatarPath: string;

  constructor(options: RendererOptions = {}) {
    this.avatarPath = options.avatarPath ?? "";
  }


  // Sound-design accents: whoosh at scripted attention-grab transitions, a soft
  // impact under zoom pushes — mixed onto the narration track before the
  // (later, server-side) music master pass so they ride above the music.
  // Public because a single-scene patch re-concats the final file from scratch,
  // which discards the accents baked in by the previous pass — the patch path
  // has to re-apply this (and the music master) or the edit silently strips
  // every effect off the whole video.
  async applySoundEffects(
    scenes: Scene[],
    scenePaths: string[],
    finalOutputFile: string,
    signal?: AbortSignal
  ): Promise<void> {
    try {
      // Same basis as the concat above, or the effects land at timestamps that
      // drift further out of place with every scene.
      const durations = scenePaths.map((p) => probeVideoStreamDuration(p) || probeDuration(p));
      const events = computeSfxEvents(scenes, durations);
      await overlaySoundEffects(finalOutputFile, events, signal);
    } catch (sfxErr) {
      logger.warn({ error: (sfxErr as Error).message }, "SFX pass failed (non-fatal)");
    }
  }

  // ── Timeline rendering ────────────────────────────────────────────────────
  //
  // Renders a compiled timeline plan. This is the path that can express an edit:
  // segments in explicit order, imported footage alongside generated scenes, and
  // a content-addressed cache so an edit only re-renders what it changed.
  //
  // renderGenerated is injected rather than called directly because only the
  // caller knows how a generated segment maps to narration, per-scene audio, the
  // stage file and the theme — VideoRenderer should not have to know about drafts.
  async renderTimeline(
    plan: RenderUnit[],
    ctx: {
      cacheDir: string;
      finalOutputPath: string;
      preset: RenderPreset;
      renderGenerated: (unit: RenderUnit, outputPath: string) => Promise<void>;
      /** Lane C handler: composite a source segment through the stage. */
      renderSourceComposite?: (unit: RenderUnit, outputPath: string) => Promise<void>;
      transitionsIn?: Array<Scene["transitionIn"]>;
      /**
       * One entry per SEAM (plan.length - 1), straight off the timeline. A null
       * entry defers to whatever `transitionsIn` derived for that seam.
       * Supplying this is what makes the rendered duration match
       * `timelineDuration()`.
       */
      transitions?: Array<{ type: string; duration: number } | null>;
      signal?: AbortSignal;
    }
  ): Promise<RenderResult> {
    if (plan.length === 0) throw new Error("renderTimeline: empty plan");
    const cacheDir = path.resolve(ctx.cacheDir);
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

    const { toRender, cached } = partitionPlan(plan, (p) => fs.existsSync(p));
    logger.info(
      `[TIMELINE RENDER] ${plan.length} segment(s): ${toRender.length} to render, ${cached.length} cache hit(s)`
    );

    // Stills and footage are independent ffmpeg processes, so a few run at
    // once; a photo story's eight shots rendered one after another before.
    // Browser-rendered scenes share one Chromium and stay sequential.
    const FFMPEG_CONCURRENCY = Math.max(1, Number(process.env.RENDER_FFMPEG_CONCURRENCY) || 3);
    const runPool = async <T,>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> => {
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
          while (next < items.length) await fn(items[next++]);
        })
      );
    };

    const renderUnit = async (unit: RenderUnit): Promise<void> => {
      if (ctx.signal?.aborted) throw new Error("Render aborted");
      if (unit.kind === "image") {
        // Must be checked before the generated branch. An image is not a stage
        // scene and has no narration to drive it — falling through to
        // renderGenerated would ask the browser to render a scene id that does
        // not exist in the script.
        // A still with ffmpeg effects (a photo story's camera move and grade) is
        // encoded ONCE, straight to its final chunk. The pre-effect chunk is not
        // written, so a later grade change can never stack a second zoom on top.
        const merged = !!unit.fxKey && unit.ffmpegEffects.length > 0;
        const target = merged ? unit.finalChunkPath : unit.chunkPath;
        if (merged && fs.existsSync(target)) return;
        await renderImageSegment({
          segment: unit.segment as ImageSegment,
          outputPath: target,
          preset: ctx.preset,
          signal: ctx.signal,
          effects: merged ? unit.ffmpegEffects : undefined,
        });
        assertChunkOutput(target);
        return;
      } else if (unit.kind === "source") {
        // Lane C: imported footage that carries motion graphics has to be
        // composited in the browser, because a filter graph cannot lay out
        // typography. Footage with no graphics keeps the cheap ffmpeg path.
        if (unit.stageEffects.length > 0 && ctx.renderSourceComposite) {
          await ctx.renderSourceComposite(unit, unit.chunkPath);
        } else {
          await extractSourceSegment({
            segment: unit.segment as SourceSegment,
            outputPath: unit.chunkPath,
            preset: ctx.preset,
            signal: ctx.signal,
          });
        }
      } else {
        await ctx.renderGenerated(unit, unit.chunkPath);
      }
      assertChunkOutput(unit.chunkPath);
    };
    for (const unit of toRender.filter((u) => u.kind === "generated")) await renderUnit(unit);
    await runPool(toRender.filter((u) => u.kind !== "generated"), FFMPEG_CONCURRENCY, renderUnit);

    // Effect pass: ffmpeg-lane effects are applied OVER the finished chunk, into
    // a separate cache entry. That is the point of the two-tier key — changing a
    // grade redoes this cheap filter pass, not the expensive stage render.
    const needsFx = plan.filter(
      (unit) => unit.fxKey && unit.ffmpegEffects.length > 0 && !fs.existsSync(unit.finalChunkPath)
    );
    await runPool(needsFx, FFMPEG_CONCURRENCY, async (unit) => {
      if (ctx.signal?.aborted) throw new Error("Render aborted");
      await applyFfmpegEffects(
        unit.chunkPath,
        unit.finalChunkPath,
        unit.ffmpegEffects,
        ctx.preset,
        unit.durationSeconds,
        ctx.signal
      );
      assertChunkOutput(unit.finalChunkPath);
      // Report BOTH lanes. Counting only the ffmpeg lane reads as "your stage
      // effects were dropped" when they were in fact rendered in the browser
      // pass, which is a genuinely misleading thing for this line to imply.
      const ff = unit.ffmpegEffects.map((e) => e.type);
      const st = unit.stageEffects.map((e) => e.type);
      logger.info(
        `[TIMELINE RENDER] ${unit.segmentId}: ${ff.length + st.length} effect(s)` +
        (ff.length ? ` — ffmpeg: ${ff.join(", ")}` : "") +
        (st.length ? ` — stage: ${st.join(", ")}` : "")
      );
    });

    // Generated chunks and normalized source slices can disagree on framerate
    // and SAR, which a stream-copy concat cannot survive. Only pay for the
    // re-encode when the timeline actually mixes the two — an all-generated
    // timeline keeps exactly the cheap path it has today.
    const isMixed = plan.some((u) => u.kind !== "generated") && plan.some((u) => u.kind === "generated");
    const chunkPaths: string[] = [];
    for (const unit of plan) {
      if (isMixed && unit.kind === "generated") {
        const normalized = unit.finalChunkPath.replace(/\.mp4$/i, ".norm.mp4");
        if (!fs.existsSync(normalized)) {
          await normalizeChunk(unit.finalChunkPath, normalized, ctx.preset, ctx.signal);
        }
        chunkPaths.push(normalized);
      } else {
        chunkPaths.push(unit.finalChunkPath);
      }
    }

    const result = await this.concatScenes(
      chunkPaths,
      cacheDir,
      ctx.finalOutputPath,
      ctx.signal,
      ctx.transitionsIn,
      ctx.preset,
      // J/L cuts: the timeline carries an A/V offset per segment.
      plan.map((u) => u.segment.audioOffset ?? 0),
      ctx.transitions
    );

    return result;
  }

  // Renders a single scene chunk to outputPath, choosing the PiP compositor
  // (pre-rendered lip-sync clip over B-roll) when both assets are available,
  // falling back to the Playwright HTML stage otherwise. Exposed publicly so
  // callers can re-render one scene (e.g. a timeline patch) without
  // re-rendering the whole video.
  async renderSceneChunk(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    narration: NarrationOutput,
    timestamps: unknown,
    allScenes: Scene[],
    signal?: AbortSignal,
    stagePath?: string,
    renderPreset?: RenderPreset,
    themeColors?: string[],
    artStyle?: string,
    stageEffects?: unknown[],
    sourceComposite?: { sourceVideoPath: string; sourceInPoint: number; sourceDuration: number }
  ): Promise<void> {
    if (
      scene.speakerId &&
      scene.brollAssetPath && fs.existsSync(scene.brollAssetPath) &&
      scene.hostVideoPath && fs.existsSync(scene.hostVideoPath)
    ) {
      await this.renderScenePiP(scene, audioPath, outputPath, signal, renderPreset);
    } else {
      await this.renderScene(scene, audioPath, outputPath, narration, timestamps, allScenes, signal, stagePath, renderPreset, themeColors, artStyle, stageEffects, sourceComposite);
    }
  }

  // Concatenates already-rendered scene chunk files into the final output.
  // Exposed publicly so a targeted re-render of a single scene can be
  // re-stitched with the other, untouched chunks already on disk.
  //
  // Fast path (unchanged): when no scene has a scripted "dissolve"/"wipe"
  // transitionIn, this is still a pure stream-copy concat demuxer join —
  // zero regression, zero re-encode cost, for the common case.
  //
  // Transition path: when at least one real transition is scripted, the
  // whole chain is instead built as a single xfade/acrossfade filter_complex
  // graph so that boundary actually crossfades/wipes instead of hard-cutting.
  async concatScenes(
    scenePaths: string[],
    workDir: string,
    finalOutputPath: string,
    signal?: AbortSignal,
    transitionsIn?: Array<Scene["transitionIn"]>,
    renderPreset?: RenderPreset,
    audioOffsets?: number[],
    timelineTransitions?: Array<{ type: string; duration: number } | null>
  ): Promise<RenderResult> {
    const resolvedDir = path.resolve(workDir);
    const finalResolved = path.resolve(finalOutputPath);
    const finalDir = path.dirname(finalResolved);
    if (!fs.existsSync(finalDir)) fs.mkdirSync(finalDir, { recursive: true });

    // Timeline transitions win when supplied; otherwise fall back to deriving
    // them from the legacy scene path's `transitionIn` strings.
    // Merged PER SEAM, not all-or-nothing. An explicit timeline transition wins
    // where one exists; every other seam still honours whatever the legacy
    // scene path derived. Choosing between the two arrays wholesale would mean
    // that declaring a single transition silently erased the scripted dissolves
    // everywhere else.
    const legacySeam = (i: number): { type: string; duration: number } | null => {
      const t = transitionsIn?.[i + 1];
      return t === "dissolve" || t === "wipe"
        ? { type: t, duration: TRANSITION_DURATION }
        : t
        ? { type: "cut", duration: 0 }
        : null;
    };
    const seams: Array<{ type: string; duration: number } | null> =
      Array.from({ length: Math.max(0, scenePaths.length - 1) }, (_, i) =>
        timelineTransitions?.[i] ?? legacySeam(i)
      );

    const hasRealTransition = scenePaths.length > 1 && seams.some((t) => t && t.type !== "cut");
    const hasSplitEdit = !!audioOffsets?.some((o) => Math.abs(o) > 0.001);

    let concatStderr = "";
    if (scenePaths.length === 1) {
      fs.copyFileSync(scenePaths[0], finalResolved);
    } else if (hasRealTransition || hasSplitEdit) {
      // ONE graph for both. These used to be mutually exclusive, and a timeline
      // carrying a J-cut and a dissolve silently rendered only the J-cut.
      concatStderr = await this.concatUnified(
        scenePaths, seams, audioOffsets ?? [], finalResolved,
        renderPreset ?? DEFAULT_RENDER_PRESET, signal
      );
    } else {
      const listFile = path.join(resolvedDir, `_concat_${Date.now()}.txt`);
      fs.writeFileSync(
        listFile,
        scenePaths.map(p => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n")
      );
      concatStderr = await spawnFfmpeg(["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", finalResolved], signal);
      fs.unlinkSync(listFile);
    }
    assertChunkOutput(finalResolved, concatStderr);

    return {
      outputFile: finalResolved,
      durationSeconds: probeDuration(finalResolved),
      sceneCount: scenePaths.length,
    };
  }



  // Builds a chained xfade (video) + acrossfade (audio) filter_complex graph
  // across every scene boundary. Boundaries scripted "dissolve"/"wipe" get a
  // real TRANSITION_DURATION blend; boundaries scripted cut/smash_cut/ping
  // (or unscripted) still go through the same graph but with a near-zero
  // HARD_CUT_DURATION so they still read as an ordinary cut — this keeps one
  // uniform, always-correctly-offset filter graph instead of branching
  // per-boundary between stream-copy and filter segments.
  /** Runs buildTransitionFilter's graph. */
  private async concatUnified(
    scenePaths: string[],
    seams: Array<{ type: string; duration: number } | null>,
    audioOffsets: number[],
    finalResolved: string,
    preset: RenderPreset,
    signal?: AbortSignal
  ): Promise<string> {
    // VIDEO STREAM duration, not the container's.
    //
    // xfade operates on the picture, but a chunk's container is as long as its
    // LONGEST stream — and the muxed audio routinely outruns the video by a few
    // milliseconds. Building offsets from the container therefore places every
    // seam slightly later than the frames actually go, and because the offsets
    // are cumulative the error compounds down a 9-transition chain until the
    // last xfade is pointed past the end of its input and emits almost nothing.
    //
    // Measured on ten real chunks: container 20.727s vs video 20.600s, a drift
    // of 0.127s. Fed the container figures the graph claimed 19.96s and ffmpeg
    // produced 2.53s of picture. Fed the video figures — same chunks, same
    // builder — it claimed 19.83s and produced 19.84s.
    //
    // The container reading is also why this looked intermittent: it only bites
    // once the accumulated drift exceeds a transition's length, so long scenes
    // hid it and short ones expose it.
    const durations = scenePaths.map((p) => probeVideoStreamDuration(p) || probeDuration(p));
    const { filter, totalSeconds: expectedSeconds } = buildTransitionFilter(durations, seams, audioOffsets, preset.fps);

    const args: string[] = [];
    for (const p of scenePaths) args.push("-i", p);
    args.push(
      "-y",
      "-filter_complex", filter,
      "-map", "[vout]",
      "-map", "[aout]",
      // xfade upconverts chroma to yuv444p by default — force back to yuv420p
      // or the file plays in VLC and is blank in every browser.
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264", "-preset", preset.ffmpegPreset, "-crf", String(preset.crf),
      "-c:a", "aac", "-b:a", "192k",
      finalResolved
    );
    const stderr = await spawnFfmpeg(args, signal);

    // Assert on the VIDEO stream, not the container. A silent audio track
    // generated at full length over a truncated picture reports a perfectly
    // healthy container duration — which is exactly how a six-segment render
    // shipped 3.6 seconds of video inside a 17.2 second file, passing every
    // check on the way out.
    const actual = probeVideoStreamDuration(finalResolved);
    if (actual > 0 && Math.abs(actual - expectedSeconds) > 0.5) {
      throw new Error(
        `transition graph produced ${actual.toFixed(2)}s of video, expected ${expectedSeconds.toFixed(2)}s ` +
        `— the filter chain dropped content`
      );
    }
    return stderr;
  }


  // Composites the speaking host's pre-rendered lip-sync clip (Sync.so
  // output, scene.hostVideoPath) as a circular PiP over the scene's B-roll
  // (scene.brollAssetPath) via ffmpeg filter_complex — bypasses the
  // Playwright HTML stage entirely for scenes with both assets available.
  private async renderScenePiP(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    signal?: AbortSignal,
    renderPreset?: RenderPreset
  ): Promise<void> {
    const preset = renderPreset ?? DEFAULT_RENDER_PRESET;
    const resolvedAudio = path.resolve(audioPath);
    if (!fs.existsSync(resolvedAudio)) throw new Error(`Audio not found: ${resolvedAudio}`);
    const brollPath = path.resolve(scene.brollAssetPath!);
    const hostVideoPath = path.resolve(scene.hostVideoPath!);

    const isBrollVideo = /\.(mp4|webm)$/i.test(brollPath);
    const durationSeconds = Math.max(0.5, scene.durationEstimate);

    const overlayX = scene.speakerId === "host_A" ? "main_w-overlay_w-50" : "50";

    const filterComplex =
      "[1:v]scale=250:250[scaled_host];" +
      "color=c=black:s=250x250,format=gray," +
      "geq='if(lte(pow(X-125,2)+pow(Y-125,2),pow(125,2)),255,0)'[mask];" +
      "[scaled_host][mask]alphamerge[circular_avatar];" +
      `[0:v][circular_avatar]overlay=x=${overlayX}:y=main_h-overlay_h-50[out_video]`;

    const inputArgs = isBrollVideo
      ? ["-i", brollPath]
      : ["-loop", "1", "-i", brollPath];

    const args = [
      "-y",
      ...inputArgs,
      "-i", hostVideoPath,
      "-i", resolvedAudio,
      "-filter_complex", filterComplex,
      "-map", "[out_video]",
      "-map", "2:a",
      "-t", String(durationSeconds),
      "-c:v", "libx264", "-preset", preset.ffmpegPreset, "-crf", String(preset.crf),
      "-c:a", "aac", "-b:a", "192k",
      "-shortest", outputPath,
    ];

    const stderr = await spawnFfmpeg(args, signal);
    assertChunkOutput(outputPath, stderr);
  }

  // The subtitle chunk shown on screen is fully built synchronously at page
  // load (buildChunkDOM(0) in index.html) — it never advances mid-scene since
  // no real word-level timestamps are threaded through. That means layout
  // correctness can be checked cheaply right after load, without waiting for
  // the full scene duration, and — critically — checked BEFORE the real
  // recording starts, so a font shrink actually lands in the recorded frames
  // instead of a live DOM patch applied after those frames were already shot.
  private async preflightSubtitleLayout(
    videoData: Record<string, unknown>,
    fontOverridePx: number | null,
    stagePath: string,
    preset: RenderPreset
  ): Promise<{ success: boolean; errors: string[]; fontPx: number }> {
    return withBrowser({ signal: undefined }, async (browser) => {
      // Preflight uses the SAME viewport the recording will use (below), so a
      // font shrink measured here is the one that actually lands in the frames.
      // NOTE: the stages hand-tune their layouts in absolute pixels against
      // 1080x1920, so a non-native preset (e.g. 720x1280 "fast", or any 16:9)
      // renders those layouts at the wrong scale. The validator is given the
      // real dimensions so it reports this honestly instead of measuring
      // against a canvas that isn't there — but making the stages themselves
      // resolution-independent is still outstanding work.
      const context = await browser.newContext({ viewport: { width: preset.width, height: preset.height } });
      const page = await context.newPage();
      await page.addInitScript((data: unknown) => {
        (globalThis as unknown as Record<string, unknown>).VIDEO_DATA = data;
      }, { ...videoData, subtitleFontOverridePx: fontOverridePx });
      await page.goto(`file:///${stagePath.replace(/\\/g, "/")}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForTimeout(300); // let fonts/layout settle before measuring

      const layout = await validateVideoLayout(page, preset.width, preset.height);
      const fontPx = await page.evaluate(() => {
        const el = document.getElementById("subtitle-text");
        return el ? parseFloat(getComputedStyle(el).fontSize) : 54;
      });
      try {
        return { ...layout, fontPx };
      } finally {
        await context.close();
      }
    });
  }

  // ── Frame-locked scene render ─────────────────────────────────────────────
  //
  // The alternative to Playwright's recordVideo, which screen-records the page
  // in wall-clock time: here the page is stepped frame by frame through an
  // explicit clock (stage-core's renderFrame), screenshotted, and piped straight
  // into x264. That buys four things recordVideo cannot:
  //
  //   1. No A/V drift. recordVideo starts at page load while audio starts at
  //      canplaythrough; the gap between them shifted every subtitle for the
  //      whole scene and nothing compensated for it. Here frame i is BY
  //      DEFINITION at t = i/fps, the same clock the audio is muxed against.
  //   2. Deterministic output — same input, same bytes, every run.
  //   3. Renders decoupled from real time instead of costing 1s per 1s.
  //   4. No dependency on autoplay actually working in headless Chromium.
  //
  // Opt-in via STAGE_FRAME_LOCK=1 while it is proven against the legacy path.
  private async renderSceneFrameLocked(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    videoData: Record<string, unknown>,
    fontOverridePx: number | null,
    stage: string,
    preset: RenderPreset,
    signal?: AbortSignal
  ): Promise<void> {
    const resolvedAudio = path.resolve(audioPath);
    const fps = preset.fps;

    await withBrowser({ signal }, async (browser) => {
      const context = await browser.newContext({
        viewport: { width: preset.width, height: preset.height },
      });
      const page = await context.newPage();

      await page.addInitScript((data: unknown) => {
        (globalThis as unknown as Record<string, unknown>).VIDEO_DATA = data;
        // Read by stage-core: suppresses audio playback and the rAF drive so the
        // page only advances when we tell it to.
        (globalThis as unknown as Record<string, unknown>).__FRAME_LOCKED = true;
      }, { ...videoData, subtitleFontOverridePx: fontOverridePx });

      await page.goto(`file:///${stage.replace(/\\/g, "/")}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForFunction(() => !!(globalThis as any).__stage, undefined, { timeout: 15_000 });

      // A composited source clip must be loaded before any frame is captured.
      // If it never loads, the stage records why; failing here is the whole
      // point, because the alternative is a silently frozen chunk that looks
      // like a successful render.
      const stageErr = await page.evaluate(() => (globalThis as any).__stageError ?? null);
      if (stageErr) throw new Error(`stage failed to initialise: ${stageErr}`);

      // The audio file is the authority on scene length — it is what the viewer
      // hears, and the stage's own word timings are derived from it.
      const audioDuration = probeDuration(resolvedAudio);
      const stageDuration = await page.evaluate(() => (globalThis as any).__stage.duration as number);
      const duration = Math.max(0.2, audioDuration || stageDuration || scene.durationEstimate || 1);
      const frameCount = Math.max(1, Math.ceil(duration * fps));

      const ff = spawnFfmpegPiped([
        "-y",
        "-f", "image2pipe", "-framerate", String(fps), "-i", "pipe:0",
        "-i", resolvedAudio,
        "-c:v", "libx264", "-preset", preset.ffmpegPreset, "-crf", String(preset.crf),
        "-pix_fmt", "yuv420p", "-r", String(fps),
        "-c:a", "aac", "-b:a", "192k",
        "-shortest",
        outputPath,
      ], signal);

      for (let i = 0; i < frameCount; i++) {
        if (signal?.aborted) throw new Error("Render aborted");
        const t = i / fps;
        // Update state, then wait for the compositor to actually paint it before
        // capturing. Without this barrier the screenshot can land on the
        // previous frame, which shows up as ~0.5% byte drift between otherwise
        // identical runs — i.e. the determinism guarantee quietly not holding.
        await page.evaluate(
          async (tt: number) => {
            const st = (globalThis as any).__stage;
            // Composited video must finish seeking before the frame is drawn,
            // or the graphics would land over the previous frame's picture.
            if (st.prepareFrame) await st.prepareFrame(tt);
            st.renderFrame(tt);
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            );
          },
          t
        );
        const buf = await page.screenshot({ type: "jpeg", quality: 92, animations: "disabled" });
        await ff.write(buf);
      }

      // Re-check after the loop: a load failure can surface mid-render, and a
      // frozen clip must not be cached as a good chunk.
      const lateErr = await page.evaluate(() => (globalThis as any).__stageError ?? null);
      if (lateErr) throw new Error(`stage failed during render: ${lateErr}`);

      const stderr = await ff.end();
      await context.close();
      assertChunkOutput(outputPath, stderr);
      logger.info(`[FRAME LOCK] scene ${scene.sceneId}: ${frameCount} frames @ ${fps}fps (${duration.toFixed(2)}s)`);
      await context.close();
    });
  }

  private async renderScene(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    narration: NarrationOutput,
    timestamps: unknown,
    allScenes: Scene[],
    signal?: AbortSignal,
    stagePath?: string,
    renderPreset?: RenderPreset,
    themeColors?: string[],
    artStyle?: string,
    stageEffects?: unknown[],
    sourceComposite?: { sourceVideoPath: string; sourceInPoint: number; sourceDuration: number }
  ): Promise<void> {
    const stage = stagePath ?? HTML_PATH;
    const preset = renderPreset ?? DEFAULT_RENDER_PRESET;
    const resolvedAudio = path.resolve(audioPath);
    if (!fs.existsSync(resolvedAudio)) throw new Error(`Audio not found: ${resolvedAudio}`);
    if (signal?.aborted) throw new Error("Render aborted");

    const tmpDir = path.join(path.dirname(outputPath), `_tmp_scene_${scene.sceneId}`);
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    // Bridge scriptWriter's speakerId ("host_A"/"host_B") to the puppet
    // stage's expected speaker field ("avatarA"/"avatarB").
    const scenesWithSpeaker = allScenes.map((s) => ({
      ...s,
      speaker: s.speakerId === "host_B" ? "avatarB" : "avatarA",
    }));

    // Scope narration/timestamps down to just this scene. Each scene renders
    // in its own isolated page against its own standalone audio file (t=0 at
    // scene start), so a whole-video narration/timestamps object would make
    // word-timing windows from other scenes collide with this scene's own
    // (every scene's alignment restarts at 0) — the page would then latch
    // onto whichever scene's word happens to match the current time first.
    const sceneNarration: NarrationOutput = {
      ...narration,
      lines: narration.lines.filter((l) => l.sceneId === scene.sceneId),
    };
    const sceneTimestamps =
      timestamps && typeof timestamps === "object"
        ? (timestamps as Record<number, unknown>)[scene.sceneId] ?? null
        : null;

    const videoData = {
      scenes: scenesWithSpeaker,
      narration: sceneNarration,
      audioPath: resolvedAudio,
      timestamps: sceneTimestamps,
      avatarPath: this.avatarPath,
      themeColors,
      artStyle,
      // Motion-graphics layer: drawn by stage-effects.js inside onFrame, so it
      // is deterministic per frame exactly like everything else on the stage.
      effects: stageEffects ?? [],
      // Lane C: imported footage composited INSIDE the stage, seeked per frame.
      ...(sourceComposite ?? {}),
    };

    // Preflight: check subtitle layout BEFORE recording starts, shrinking the
    // font and retrying if it doesn't fit. Doing this after recording (as a
    // live DOM patch) would be a no-op visually — the frames showing the
    // overflow would already be captured — so this has to happen first.
    let fontOverridePx: number | null = null;
    let preflight = await this.preflightSubtitleLayout(videoData, fontOverridePx, stage, preset);
    let shrinkAttempts = 0;
    while (!preflight.success && shrinkAttempts < MAX_SHRINK_ATTEMPTS) {
      shrinkAttempts++;
      fontOverridePx = Math.max(MIN_SUBTITLE_PX, Math.round(preflight.fontPx * SHRINK_FACTOR));
      logger.warn(
        `[LAYOUT DEGRADE] scene ${scene.sceneId}: shrinking subtitle to ${fontOverridePx}px ` +
        `(attempt ${shrinkAttempts}/${MAX_SHRINK_ATTEMPTS}) after: ${preflight.errors.join("; ")}`
      );
      preflight = await this.preflightSubtitleLayout(videoData, fontOverridePx, stage, preset);
    }
    if (!preflight.success) {
      logger.warn(
        `[LAYOUT DEGRADE] scene ${scene.sceneId}: proceeding with best-effort layout after ${shrinkAttempts} attempts:\n  ` +
        preflight.errors.join("\n  ")
      );
    }

    // Frame-locked path: deterministic, drift-free, and decoupled from real
    // time. Opt-in while it is validated side by side against recordVideo —
    // EXCEPT when a source clip is being composited, where it is the only
    // correct path and therefore mandatory.
    //
    // The legacy recordVideo path captures the page as it plays in real time
    // and never seeks the <video> element, so the composited clip stays pinned
    // on its first frame for the whole chunk. That produces a freeze-frame with
    // correctly animating overlays on top: output that looks deliberate, passes
    // every duration and file-size check, and is completely wrong.
    if (shouldFrameLock({ envFlag: process.env.STAGE_FRAME_LOCK, hasSourceComposite: !!sourceComposite })) {
      await this.renderSceneFrameLocked(
        scene, resolvedAudio, outputPath, videoData, fontOverridePx, stage, preset, signal
      );
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      return;
    }

    const isMock = process.argv.includes("--mock");
    await withBrowser({ headless: !isMock, slowMo: isMock ? 50 : undefined, signal }, async (browser) => {
      const context = await browser.newContext({
        viewport: { width: preset.width, height: preset.height },
        recordVideo: { dir: tmpDir, size: { width: preset.width, height: preset.height } },
      });

      const page = await context.newPage();

      await page.addInitScript((data: unknown) => {
        (globalThis as unknown as Record<string, unknown>).VIDEO_DATA = data;
      }, { ...videoData, subtitleFontOverridePx: fontOverridePx });

      const renderComplete = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Scene ${scene.sceneId} render timed out`)), 360_000);
        signal?.addEventListener("abort", () => { clearTimeout(timeout); reject(new Error("Render aborted")); }, { once: true });
        page.on("console", msg => {
          if (msg.text() === "RENDER_COMPLETE") { clearTimeout(timeout); resolve(); }
        });
      });

      await page.goto(`file:///${stage.replace(/\\/g, "/")}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await renderComplete;

      if (signal?.aborted) { await context.close(); await browser.close(); throw new Error("Render aborted"); }

      // Sanity-check only — the real fix (font shrink, if needed) already
      // happened in the preflight above and is baked into these frames. A
      // failure here no longer aborts the job; it's just logged for review.
      const layout = await validateVideoLayout(page, preset.width, preset.height);
      if (!layout.success) {
        logger.warn(`[LAYOUT WARNING] scene ${scene.sceneId} recorded with residual issues:\n  ${layout.errors.join("\n  ")}`);
      }

      // recordVideo flushes the file on CONTEXT close, so this must happen
      // before the mux reads it. The browser itself stays up for the next scene.
      const silentMp4 = await page.video()!.path();
      await context.close();

      // Per-scene mux is narration-only. Background music is applied ONCE as a
      // final master pass over the concatenated video (masterMixMusic) so it's
      // a single cohesive track ducked against the whole narration — not a loop
      // restarting every scene.
      // No scale/crop here: the recording already happened at the preset's
      // dimensions (see the browser context above), so this pass only muxes
      // narration onto the silent capture and encodes.
      const muxArgs = [
        "-y", "-i", silentMp4, "-i", resolvedAudio,
        "-c:v", "libx264", "-preset", preset.ffmpegPreset, "-crf", String(preset.crf),
        "-c:a", "aac", "-b:a", "192k", "-shortest", outputPath
      ];

      const muxStderr = await spawnFfmpeg(muxArgs, signal);
      assertChunkOutput(outputPath, muxStderr);
    });

    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// Final master pass: mixes a composed instrumental UNDER the video's narration
// like a human editor — the music ducks when the voice speaks (sidechain
// compression keyed by the narration), is EQ-carved out of the voice band,
// mastered to broadcast loudness (~-14 LUFS), and faded in/out. Video is
// stream-copied; only the audio is re-encoded. Writes to a temp file then
// renames over the input, so the final path is unchanged for callers.
/** Music level, in dB relative to the default bed. */
export const MUSIC_GAIN_RANGE = { min: -12, max: 6, default: 0 };

/**
 * The music bed, before ducking, as a linear multiplier.
 *
 * 0.06, and it was 0.6 — twenty decibels too loud, which is why the narration
 * was hard to make out. Measured on a real narration clip against a real
 * generated score, the old value put the music BETWEEN the lines at -0.4 dB
 * relative to the speech: the bed was as loud as the voice.
 *
 * Separation measured across a sweep at this geometry:
 *
 *     bed 0.60  ->   -0.4 dB   (the old default: unusable)
 *     bed 0.18  ->    5.9 dB
 *     bed 0.12  ->    8.7 dB
 *     bed 0.06  ->   13.4 dB   (here)
 *     bed 0.05  ->   15.0 dB
 *
 * Speech over music wants the bed roughly 12-18 dB down, so 0.06 sits in the
 * middle of the band and leaves the gain control room in both directions.
 *
 * Worth recording: the sidechain duck was NOT the fault and was not changed. It
 * measures 7.6 dB of duck under speech, which is healthy. An initial reading
 * suggested it did nothing, but that was the measurement — during speech the
 * voice dominates the meter, so ducking is invisible unless the music is
 * isolated.
 */
export const MUSIC_BED = 0.06;

/** dB offset to a linear multiplier on the bed. */
export function musicVolumeFor(gainDb: number): number {
  const clamped = Math.max(MUSIC_GAIN_RANGE.min, Math.min(MUSIC_GAIN_RANGE.max, gainDb || 0));
  return Number((MUSIC_BED * Math.pow(10, clamped / 20)).toFixed(4));
}

/** Loudness statistics from loudnorm's analysis pass. */
interface LoudnessStats {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

const LOUDNESS_TARGET = "I=-14:TP=-1.5:LRA=11";

/**
 * Pass 1: run the mix through loudnorm in analysis mode and read the JSON it
 * prints to stderr. Decodes to null — no encoding, so it costs a decode of the
 * audio and nothing else.
 *
 * Returns null on any failure, in which case the caller falls back to the
 * single-pass filter. A slightly-off master beats a failed render.
 */
async function measureLoudness(
  videoPath: string,
  musicPath: string,
  premix: string,
  durationSeconds: number,
  signal?: AbortSignal
): Promise<LoudnessStats | null> {
  try {
    const stderr = await spawnFfmpeg([
      "-y",
      "-i", videoPath,
      "-stream_loop", "-1", "-i", musicPath,
      "-filter_complex", `${premix},loudnorm=${LOUDNESS_TARGET}:print_format=json[a]`,
      "-map", "[a]",
      "-t", String(durationSeconds),
      "-f", "null", "-",
    ], signal);

    // loudnorm prints its JSON as the LAST object in the stderr stream.
    const start = stderr.lastIndexOf("{");
    const end = stderr.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    const parsed = JSON.parse(stderr.slice(start, end + 1)) as LoudnessStats;
    return parsed.input_i !== undefined ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Pass 2's filter. With measurements, `linear=true` applies ONE constant gain
 * across the whole programme — transparent, no pumping. Without them this
 * degrades to the old single-pass behaviour rather than failing.
 */
function loudnormFilter(m: LoudnessStats | null): string {
  if (!m) return `loudnorm=${LOUDNESS_TARGET}`;
  return (
    `loudnorm=${LOUDNESS_TARGET}` +
    `:measured_I=${m.input_i}:measured_TP=${m.input_tp}` +
    `:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}` +
    `:offset=${m.target_offset}:linear=true:print_format=summary`
  );
}

export async function masterMixMusic(
  videoPath: string,
  musicPath: string,
  durationSeconds: number,
  signal?: AbortSignal,
  gainDb = 0
): Promise<void> {
  const resolvedVideo = path.resolve(videoPath);
  const resolvedMusic = path.resolve(musicPath);
  if (!fs.existsSync(resolvedVideo)) throw new Error(`master mix: video not found ${resolvedVideo}`);
  if (!fs.existsSync(resolvedMusic)) throw new Error(`master mix: music not found ${resolvedMusic}`);

  const fadeOutStart = Math.max(0, durationSeconds - 2);
  const tmpOut = resolvedVideo.replace(/\.mp4$/i, `_mastered_${Date.now()}.mp4`);

  // [1:a] music: high/low-pass to carve space for the voice, then ducked by the
  // narration [0:a] via sidechaincompress; mixed back with the narration; whole
  // mix normalized to -14 LUFS; fade in at the top and out at the tail.
  // release=600ms matches the 500-800ms "organic, not glitchy" range documented
  // for professional ducking (Premiere Essential Sound fade guidance) — the
  // original 350ms recovered from a duck slightly faster than that.
  // The mix, up to but not including loudness normalisation. Built once and
  // reused by both loudnorm passes so the measurement describes exactly the
  // signal the second pass normalises.
  const premix =
    `[1:a]aformat=channel_layouts=stereo,highpass=f=200,lowpass=f=9000,volume=${musicVolumeFor(gainDb)}[mraw];` +
    `[mraw][0:a]sidechaincompress=threshold=0.03:ratio=8:attack=15:release=600[mduck];` +
    `[0:a][mduck]amix=inputs=2:duration=first:dropout_transition=0`;

  // Two passes, not one. Single-pass loudnorm is a DYNAMIC normaliser: it
  // gain-rides the programme in real time, which pumps under a ducked music bed
  // and does not reliably land on the target it was asked for. Measuring first
  // and then applying a linear gain with those measurements is the only mode
  // that actually delivers -14 LUFS / -1.5 dBTP, which is what this function
  // claims to do and what every platform normalises against.
  const measured = await measureLoudness(resolvedVideo, resolvedMusic, premix, durationSeconds, signal);

  const filter =
    `${premix},` +
    `${loudnormFilter(measured)},` +
    `afade=t=in:st=0:d=1.5,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2[a]`;

  const args = [
    "-y",
    "-i", resolvedVideo,
    "-stream_loop", "-1", "-i", resolvedMusic, // loop music in case it's shorter than the video
    "-filter_complex", filter,
    "-map", "0:v", "-map", "[a]",
    "-c:v", "copy",
    "-c:a", "aac", "-b:a", "192k",
    "-t", String(durationSeconds),
    tmpOut,
  ];

  const stderr = await spawnFfmpeg(args, signal);
  assertChunkOutput(tmpOut, stderr);
  fs.renameSync(tmpOut, resolvedVideo);
}

// Trims dead air off the END of a narration clip — "professional editors
// systematically trim the microseconds of silence... before a cut." Only the
// TAIL is trimmed (never the head): our scenes are concatenated back-to-back,
// so trailing silence is exactly the dead air sitting right before the hard
// cut to the next scene, and trimming it doesn't require shifting the
// per-word timestamp JSON already written alongside this file (every
// timestamp is relative to t=0 at the start, which is untouched). Leaves a
// small `stop_silence` buffer so the cut isn't a razor-abrupt clip. Silently
// no-ops (keeps the original) on any failure or if the result looks
// over-trimmed, so a misfire never damages narration.
export async function trimTrailingSilence(mp3Path: string, signal?: AbortSignal): Promise<void> {
  const resolved = path.resolve(mp3Path);
  if (!fs.existsSync(resolved)) return;

  const originalDuration = probeDuration(resolved);
  if (originalDuration <= 0) return;

  const tmpOut = resolved.replace(/\.mp3$/i, `_trimmed_${Date.now()}.mp3`);
  try {
    await spawnFfmpeg([
      "-y", "-i", resolved,
      "-af", "silenceremove=stop_periods=1:stop_duration=0.3:stop_threshold=-45dB:stop_silence=0.15",
      // VBR ~245kbps, not the old CBR 128k. This re-encode exists only to shave
      // dead air off a tail; doing it at half the source bitrate degraded every
      // narration clip in the pipeline before it had even been muxed once.
      "-c:a", "libmp3lame", "-q:a", "0",
      tmpOut,
    ], signal);

    const trimmedDuration = probeDuration(tmpOut);
    // Safety clamp: real speech should never be mostly silence. If the trim
    // removed more than a couple seconds or a large fraction of the clip,
    // trust the original over a probable false-positive VAD cut.
    const removed = originalDuration - trimmedDuration;
    const overTrimmed = trimmedDuration <= 0 || removed > 2.5 || trimmedDuration < originalDuration * 0.5;
    if (overTrimmed) {
      try { fs.unlinkSync(tmpOut); } catch { /* nothing to clean up */ }
      return;
    }
    fs.renameSync(tmpOut, resolved);
  } catch {
    try { fs.unlinkSync(tmpOut); } catch { /* nothing to clean up */ }
    // Non-fatal — the render proceeds with the untrimmed (still valid) audio.
  }
}
