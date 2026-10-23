import fs from "fs";
import path from "path";
import { withBrowser } from "../core/browserPool";
import { z } from "zod";
import { validateVideoLayout, type LayoutValidationResult } from "./layoutValidator";
import type { SceneLayoutReport } from "../pipeline/renderQuality";

import { overlaySoundEffects, computeSfxEvents } from "./soundEffects";
import type { CanvasSize, QualityPreset } from "../pipeline/styleSpec";
import { FFMPEG, assertChunkOutput, writeChunkAtomically, spawnFfmpeg, spawnFfmpegPiped, probeMediaDuration as probeDuration, probeVideoStreamDuration } from "../core/ffmpeg";
import { extractSourceSegment, renderImageSegment, normalizeChunk, applyFfmpegEffects } from "./segmentRenderer";
import { partitionPlan, type RenderUnit } from "../pipeline/timelineCompiler";
import type { ImageSegment, SourceSegment } from "../pipeline/timeline";
import { logger } from "../core/logger";
import { shouldFrameLock, DEFAULT_RENDER_PRESET, type RenderPreset } from "./renderPresets";
import { buildTransitionFilter } from "./transitionFilter";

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

const SceneSchema = z.object({
  sceneId: z.number(),
  text: z.string(),
  visualCue: z.string(),
  durationEstimate: z.number(),
  // The script's audio.pauseAfter for this scene: real silence held after the
  // narration, so scenes do not run into each other. Zero on the last scene.
  pauseAfter: z.number().optional(),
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

// Blend length for a scripted dissolve/wipe on the legacy scene path.
const TRANSITION_DURATION = 0.5;  // seconds — scripted dissolve/wipe blend length

// Subtitle layout degrade-and-retry tuning — see preflightSubtitleLayout().
const MAX_SHRINK_ATTEMPTS = 3;
const SHRINK_FACTOR       = 0.85;
const MIN_SUBTITLE_PX     = 30;


/** Where a scene chunk's layout report is kept, next to the chunk. */
export function layoutReportPath(chunkPath: string): string {
  return `${chunkPath}.layout.json`;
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
  ): Promise<SceneLayoutReport | null> {
    // The chunk path is the render cache key, so the encode lands there only
    // once it is complete; a cancelled render leaves nothing to be served.
    let report: SceneLayoutReport | null = null;
    await writeChunkAtomically(outputPath, async (part) => {
      if (
        scene.speakerId &&
        scene.brollAssetPath && fs.existsSync(scene.brollAssetPath) &&
        scene.hostVideoPath && fs.existsSync(scene.hostVideoPath)
      ) {
        await this.renderScenePiP(scene, audioPath, part, signal, renderPreset);
      } else {
        report = await this.renderScene(scene, audioPath, part, narration, timestamps, allScenes, signal, stagePath, renderPreset, themeColors, artStyle, stageEffects, sourceComposite);
      }
    });
    // Beside the chunk, so a cache hit still reports how its caption fared.
    if (report) fs.writeFileSync(layoutReportPath(outputPath), JSON.stringify(report), "utf8");
    return report;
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
  ): Promise<LayoutValidationResult & { fontPx: number }> {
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
      // The scene's pause is held after the narration ends, which is the gap
      // between one scene and the next. -shortest would otherwise cut the chunk
      // back to the narration, so the audio is padded by the same amount.
      // durationEstimate already spans to the next scene's timestamp, so the
      // tail is only added when the audio file is the authority.
      const tail = audioDuration ? Math.max(0, scene.pauseAfter ?? 0) : 0;
      const duration = Math.max(0.2, (audioDuration || stageDuration || scene.durationEstimate || 1) + tail);
      const frameCount = Math.max(1, Math.ceil(duration * fps));

      const ff = spawnFfmpegPiped([
        "-y",
        "-f", "image2pipe", "-framerate", String(fps), "-i", "pipe:0",
        "-i", resolvedAudio,
        "-c:v", "libx264", "-preset", preset.ffmpegPreset, "-crf", String(preset.crf),
        "-pix_fmt", "yuv420p", "-r", String(fps),
        "-c:a", "aac", "-b:a", "192k",
        ...(tail > 0.05 ? ["-af", `apad=pad_dur=${tail.toFixed(2)}`] : []),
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
  ): Promise<SceneLayoutReport> {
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

    const layoutReport: SceneLayoutReport = {
      sceneId: scene.sceneId,
      canvas: { width: preset.width, height: preset.height },
      captionBox: preflight.captionBox ?? null,
      shrinkAttempts,
      fontPx: preflight.fontPx ?? null,
      degraded: !preflight.success,
      breaches: preflight.breaches ?? [],
      errors: preflight.errors,
    };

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
      return layoutReport;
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
    return layoutReport;
  }
}
