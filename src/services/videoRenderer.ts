import fs from "fs";
import path from "path";
import { execSync } from "child_process";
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
});

type Scene = z.infer<typeof SceneSchema>;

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
    timestamps: unknown
  ): Promise<RenderResult> {
    if (scenes.length !== audioPaths.length) {
      throw new Error("scenes and audioPaths must have the same length");
    }

    const resolvedDir = path.resolve(outputDir);
    if (!fs.existsSync(resolvedDir)) fs.mkdirSync(resolvedDir, { recursive: true });

    const scenePaths: string[] = [];

    for (let i = 0; i < scenes.length; i++) {
      const sceneOut = path.join(resolvedDir, `scene_${scenes[i].sceneId}.mp4`);
      await this.renderScene(
        scenes[i],
        audioPaths[i],
        sceneOut,
        narration,
        timestamps,
        scenes
      );
      scenePaths.push(sceneOut);
    }

    const finalResolved = path.resolve(finalOutputPath);
    const finalDir = path.dirname(finalResolved);
    if (!fs.existsSync(finalDir)) fs.mkdirSync(finalDir, { recursive: true });

    if (scenePaths.length === 1) {
      fs.copyFileSync(scenePaths[0], finalResolved);
    } else {
      const listFile = path.join(resolvedDir, `_concat_${Date.now()}.txt`);
      fs.writeFileSync(
        listFile,
        scenePaths.map(p => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n")
      );
      execSync(
        `"${FFMPEG}" -y -f concat -safe 0 -i "${listFile}" -c copy "${finalResolved}"`,
        { stdio: "pipe" }
      );
      fs.unlinkSync(listFile);
    }

    return {
      outputFile: finalResolved,
      durationSeconds: this.probeDuration(finalResolved),
      sceneCount: scenes.length,
    };
  }

  private async renderScene(
    scene: Scene,
    audioPath: string,
    outputPath: string,
    narration: NarrationOutput,
    timestamps: unknown,
    allScenes: Scene[]
  ): Promise<void> {
    const resolvedAudio = path.resolve(audioPath);
    if (!fs.existsSync(resolvedAudio)) {
      throw new Error(`Audio not found: ${resolvedAudio}`);
    }

    const tmpDir = path.join(path.dirname(outputPath), `_tmp_scene_${scene.sceneId}`);
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    const videoData = {
      scenes: allScenes,
      narration,
      audioPath: resolvedAudio,
      timestamps,
      avatarPath: this.avatarPath,
    };

    const isMock = process.argv.includes("--mock");
    const browser = await chromium.launch({ headless: !isMock, slowMo: isMock ? 50 : undefined });
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1920 },
      recordVideo: {
        dir: tmpDir,
        size: { width: 1080, height: 1920 },
      },
    });

    const page = await context.newPage();

    await page.addInitScript((data: unknown) => {
      /* eslint-disable no-undef */
      (globalThis as unknown as Record<string, unknown>).VIDEO_DATA = data;
    }, videoData);

    const renderComplete = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Scene ${scene.sceneId} render timed out`)), 360_000);
      page.on("console", msg => {
        if (msg.text() === "RENDER_COMPLETE") {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    await page.goto(`file:///${HTML_PATH.replace(/\\/g, "/")}`, { waitUntil: "domcontentloaded" });
    await renderComplete;

    // Pre-flight layout validation before capturing the frame
    const layout = await validateVideoLayout(page);
    if (!layout.success) {
      await context.close();
      await browser.close();
      throw new Error(
        `Layout validation failed for scene ${scene.sceneId}:\n  ${layout.errors.join("\n  ")}`
      );
    }

    const silentMp4 = await page.video()!.path();
    await context.close();
    await browser.close();

    // Mux silent video with ElevenLabs audio
    execSync(
      `"${FFMPEG}" -y -i "${silentMp4}" -i "${resolvedAudio}" -c:v libx264 -preset fast -crf 23 -c:a aac -b:a 192k -shortest "${outputPath}"`,
      { stdio: "pipe" }
    );

    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  private probeDuration(filePath: string): number {
    try {
      const out = execSync(
        `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${filePath}"`
      ).toString().trim();
      return parseFloat(out) || 0;
    } catch {
      return 0;
    }
  }
}
