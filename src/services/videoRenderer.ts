import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { chromium } from "playwright";
import { z } from "zod";
import type { NarrationOutput } from "../agents/narrator";
import { validateVideoLayout } from "../test/layoutValidator";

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
const FFMPEG    = process.env.FFMPEG_PATH ?? "ffmpeg";
const BGM_PATH  = path.resolve(__dirname, "../../assets/audio/bgm/background_music.mp3");

// Resolves with the process's captured stderr text (even on success) so
// callers can surface it if a post-render sanity check (size, etc.) fails.
function spawnFfmpeg(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args, { stdio: "pipe", signal });
    const stderr: Buffer[] = [];
    proc.stdout?.on("data", (chunk: Buffer) => console.log("[FFMPEG STDOUT]:", chunk.toString()));
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      console.log("[FFMPEG LIVE STREAM]:", chunk.toString());
    });
    proc.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ABORT_ERR") {
        reject(new Error("ffmpeg aborted"));
      } else {
        reject(new Error(`ffmpeg error: ${err.message}`));
      }
    });
    proc.on("close", (code) => {
      const stderrText = Buffer.concat(stderr).toString();
      if (code === 0 || code === null) {
        resolve(stderrText);
      } else {
        console.error("[FFMPEG COMPILATION CRASH]:", stderrText);
        reject(new Error(`ffmpeg exited ${code}: ${stderrText.slice(-300)}`));
      }
    });
  });
}

const MIN_CHUNK_BYTES = 10 * 1024;

// Subtitle layout degrade-and-retry tuning — see preflightSubtitleLayout().
const MAX_SHRINK_ATTEMPTS = 3;
const SHRINK_FACTOR       = 0.85;
const MIN_SUBTITLE_PX     = 30;

function assertChunkOutput(outputPath: string, ffmpegStderr = ""): void {
  const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
  if (size === 0) {
    console.error("[FFMPEG COMPILATION CRASH]:", ffmpegStderr);
    throw new Error("FFmpeg generated an empty 0-byte video container.");
  }
  if (size < MIN_CHUNK_BYTES) {
    console.error("[FFMPEG CHUNK TOO SMALL]:", ffmpegStderr);
    throw new Error(`FFmpeg chunk '${outputPath}' is suspiciously small (${size} bytes) — halting.`);
  }
}

function probeDuration(filePath: string): number {
  try {
    const { execSync } = require("child_process") as typeof import("child_process");
    const out = execSync(
      `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${filePath}"`
    ).toString().trim();
    return parseFloat(out) || 0;
  } catch {
    return 0;
  }
}

export class VideoRenderer {
  private avatarPath: string;

  constructor(options: RendererOptions = {}) {
    this.avatarPath = options.avatarPath ?? "";
  }

  async renderFull(
    scenes: Scene[],
    audioPaths: string[],
    outputDir: string,
    finalOutputPath: string,
    narration: NarrationOutput,
    timestamps: unknown,
    signal?: AbortSignal
  ): Promise<RenderResult> {
    if (scenes.length !== audioPaths.length) {
      throw new Error("scenes and audioPaths must have the same length");
    }

    const resolvedDir = path.resolve(outputDir);
    if (!fs.existsSync(resolvedDir)) fs.mkdirSync(resolvedDir, { recursive: true });

    const scenePaths: string[] = [];

    for (let i = 0; i < scenes.length; i++) {
      if (signal?.aborted) throw new Error("Render aborted");
      console.log(`[RENDER ENGINE HEARTBEAT]: Starting Scene ${i + 1}/${scenes.length}...`);
      const sceneOut = path.join(resolvedDir, `scene_${scenes[i].sceneId}.mp4`);
      await this.renderSceneChunk(scenes[i], audioPaths[i], sceneOut, narration, timestamps, scenes, signal);
      console.log(`[RENDER ENGINE HEARTBEAT]: Finished Scene ${i + 1}/${scenes.length}.`);
      scenePaths.push(sceneOut);
    }

    if (signal?.aborted) throw new Error("Render aborted");

    return this.concatScenes(scenePaths, resolvedDir, finalOutputPath, signal);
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
    signal?: AbortSignal
  ): Promise<void> {
    if (
      scene.speakerId &&
      scene.brollAssetPath && fs.existsSync(scene.brollAssetPath) &&
      scene.hostVideoPath && fs.existsSync(scene.hostVideoPath)
    ) {
      await this.renderScenePiP(scene, audioPath, outputPath, signal);
    } else {
      await this.renderScene(scene, audioPath, outputPath, narration, timestamps, allScenes, signal);
    }
  }

  // Concatenates already-rendered scene chunk files (stream-copy, no
  // re-encode) into the final output. Exposed publicly so a targeted
  // re-render of a single scene can be re-stitched with the other,
  // untouched chunks already on disk.
  async concatScenes(
    scenePaths: string[],
    workDir: string,
    finalOutputPath: string,
    signal?: AbortSignal
  ): Promise<RenderResult> {
    const resolvedDir = path.resolve(workDir);
    const finalResolved = path.resolve(finalOutputPath);
    const finalDir = path.dirname(finalResolved);
    if (!fs.existsSync(finalDir)) fs.mkdirSync(finalDir, { recursive: true });

    let concatStderr = "";
    if (scenePaths.length === 1) {
      fs.copyFileSync(scenePaths[0], finalResolved);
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

  // Composites the speaking host's pre-rendered lip-sync clip (Sync.so
  // output, scene.hostVideoPath) as a circular PiP over the scene's B-roll
  // (scene.brollAssetPath) via ffmpeg filter_complex — bypasses the
  // Playwright HTML stage entirely for scenes with both assets available.
  private async renderScenePiP(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    signal?: AbortSignal
  ): Promise<void> {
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
      "-c:v", "libx264", "-preset", "fast", "-crf", "23",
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
    fontOverridePx: number | null
  ): Promise<{ success: boolean; errors: string[]; fontPx: number }> {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1080, height: 1920 } });
      const page = await context.newPage();
      await page.addInitScript((data: unknown) => {
        (globalThis as unknown as Record<string, unknown>).VIDEO_DATA = data;
      }, { ...videoData, subtitleFontOverridePx: fontOverridePx });
      await page.goto(`file:///${HTML_PATH.replace(/\\/g, "/")}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForTimeout(300); // let fonts/layout settle before measuring

      const layout = await validateVideoLayout(page);
      const fontPx = await page.evaluate(() => {
        const el = document.getElementById("subtitle-text");
        return el ? parseFloat(getComputedStyle(el).fontSize) : 54;
      });
      return { ...layout, fontPx };
    } finally {
      await browser.close();
    }
  }

  private async renderScene(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    narration: NarrationOutput,
    timestamps: unknown,
    allScenes: Scene[],
    signal?: AbortSignal
  ): Promise<void> {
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
    };

    // Preflight: check subtitle layout BEFORE recording starts, shrinking the
    // font and retrying if it doesn't fit. Doing this after recording (as a
    // live DOM patch) would be a no-op visually — the frames showing the
    // overflow would already be captured — so this has to happen first.
    let fontOverridePx: number | null = null;
    let preflight = await this.preflightSubtitleLayout(videoData, fontOverridePx);
    let shrinkAttempts = 0;
    while (!preflight.success && shrinkAttempts < MAX_SHRINK_ATTEMPTS) {
      shrinkAttempts++;
      fontOverridePx = Math.max(MIN_SUBTITLE_PX, Math.round(preflight.fontPx * SHRINK_FACTOR));
      console.warn(
        `[LAYOUT DEGRADE] scene ${scene.sceneId}: shrinking subtitle to ${fontOverridePx}px ` +
        `(attempt ${shrinkAttempts}/${MAX_SHRINK_ATTEMPTS}) after: ${preflight.errors.join("; ")}`
      );
      preflight = await this.preflightSubtitleLayout(videoData, fontOverridePx);
    }
    if (!preflight.success) {
      console.warn(
        `[LAYOUT DEGRADE] scene ${scene.sceneId}: proceeding with best-effort layout after ${shrinkAttempts} attempts:\n  ` +
        preflight.errors.join("\n  ")
      );
    }

    const isMock = process.argv.includes("--mock");
    const browser = await chromium.launch({
      headless: !isMock,
      slowMo:   isMock ? 50 : undefined,
    });

    // Abort handler: close browser immediately on cancellation
    const abortHandler = async () => {
      try { await browser.close(); } catch {}
    };
    signal?.addEventListener("abort", abortHandler, { once: true });

    try {
      const context = await browser.newContext({
        viewport: { width: 1080, height: 1920 },
        recordVideo: { dir: tmpDir, size: { width: 1080, height: 1920 } },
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

      await page.goto(`file:///${HTML_PATH.replace(/\\/g, "/")}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await renderComplete;

      if (signal?.aborted) { await context.close(); await browser.close(); throw new Error("Render aborted"); }

      // Sanity-check only — the real fix (font shrink, if needed) already
      // happened in the preflight above and is baked into these frames. A
      // failure here no longer aborts the job; it's just logged for review.
      const layout = await validateVideoLayout(page);
      if (!layout.success) {
        console.warn(`[LAYOUT WARNING] scene ${scene.sceneId} recorded with residual issues:\n  ${layout.errors.join("\n  ")}`);
      }

      const silentMp4 = await page.video()!.path();
      await context.close();
      await browser.close();

      const hasBgm = fs.existsSync(BGM_PATH);
      const muxArgs = hasBgm
        ? ["-y", "-i", silentMp4, "-i", resolvedAudio, "-i", BGM_PATH,
           "-filter_complex", "[2:a]volume=0.12[bg];[1:a][bg]amix=inputs=2:duration=first:dropout_transition=2[a]",
           "-map", "0:v", "-map", "[a]",
           "-c:v", "libx264", "-preset", "fast", "-crf", "23",
           "-c:a", "aac", "-b:a", "192k", "-shortest", outputPath]
        : ["-y", "-i", silentMp4, "-i", resolvedAudio,
           "-c:v", "libx264", "-preset", "fast", "-crf", "23",
           "-c:a", "aac", "-b:a", "192k", "-shortest", outputPath];

      const muxStderr = await spawnFfmpeg(muxArgs, signal);
      assertChunkOutput(outputPath, muxStderr);
    } finally {
      signal?.removeEventListener("abort", abortHandler);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}
