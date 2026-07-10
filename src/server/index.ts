import path from "path";
import { config } from "dotenv";

// Load .env from project root BEFORE importing modules that construct API
// clients (GoogleGenAI, ElevenLabs) at import time — those clients capture
// process.env.* at import time, so config() must run first. This file can
// now be run directly (`ts-node src/server/index.ts`), not just via src/index.ts.
config({ path: path.resolve(__dirname, "../../.env") });

import fs from "fs";
import { execSync } from "child_process";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { randomUUID } from "crypto";
import express, { Request, Response } from "express";
import multer from "multer";
import { PDFParse } from "pdf-parse";
import mammoth from "mammoth";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { JobQueueManager } from "../pipeline/queue";
import { PublisherAgent } from "../agents/publisher";
import { ScriptwriterAgent, type SceneRow } from "../agents/scriptWriter";
import { DraftsDB } from "../pipeline/db";
import { VideoRenderer } from "../services/videoRenderer";
import { AssetMatcherAgent } from "../agents/assetMatcher";
import type { NarrationOutput } from "../agents/narrator";

const WEB_DIR = path.resolve(__dirname, "../web");
const RESEARCH_UPLOAD_DIR = path.resolve(__dirname, "../../uploads/research");
if (!fs.existsSync(RESEARCH_UPLOAD_DIR)) fs.mkdirSync(RESEARCH_UPLOAD_DIR, { recursive: true });

const researchUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, RESEARCH_UPLOAD_DIR),
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname)}`),
  }),
});

const VOICE_UPLOAD_DIR = path.resolve(__dirname, "../../uploads/voices");
if (!fs.existsSync(VOICE_UPLOAD_DIR)) fs.mkdirSync(VOICE_UPLOAD_DIR, { recursive: true });

const voiceUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, VOICE_UPLOAD_DIR),
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname)}`),
  }),
});

const PUBLIC_DIR = path.resolve(__dirname, "../../public");
const AVATAR_DIR = path.join(PUBLIC_DIR, "assets/avatars");
if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });

const CARTOON_DIR = path.join(PUBLIC_DIR, "assets/cartoons");
if (!fs.existsSync(CARTOON_DIR)) fs.mkdirSync(CARTOON_DIR, { recursive: true });

const SYNC_OUTPUT_DIR = path.join(PUBLIC_DIR, "output");
if (!fs.existsSync(SYNC_OUTPUT_DIR)) fs.mkdirSync(SYNC_OUTPUT_DIR, { recursive: true });

const SYNC_API_BASE = "https://api.sync.so/v2";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Memory storage — the fixed host_A/host_B target filename depends on the
// "host" body field, which diskStorage's filename callback can't reliably
// read (multipart field ordering isn't guaranteed to precede the file part).
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

let queue: JobQueueManager | null = null;
const draftsDb = new DraftsDB();
const scriptwriter = new ScriptwriterAgent();
const assetMatcher = new AssetMatcherAgent();
const DEFAULT_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb"; // George

// Adapts the dashboard's dual-column SceneRow (scriptWriter.ts) into the flat
// Scene shape videoRenderer.ts/assetMatcher.ts expect (CLI pipeline's format).
function draftScenesToRendererScenes(scenes: SceneRow[], totalSeconds: number) {
  return scenes.map((s, idx) => {
    const next = scenes[idx + 1];
    const durationEstimate = Math.max(0.5, (next ? next.visual.timestamp : totalSeconds) - s.visual.timestamp);
    // No 1:1 equivalent for wipe/dissolve/cut — only "ping" (pattern-interrupt)
    // and "smash_cut" map onto the renderer's zoom gestures.
    const actionMarker: "zoom_in" | "zoom_out" | "none" =
      s.visual.transition === "ping" ? "zoom_in" :
      s.visual.transition === "smash_cut" ? "zoom_out" : "none";
    return {
      sceneId: s.sceneId,
      text: s.audio.text,
      visualCue: s.visual.action,
      durationEstimate,
      actionMarker,
      speakerId: s.speakerId,
    };
  });
}

function buildVocalFxFilter(vocalFx?: string): string | null {
  switch (vocalFx) {
    case "robot":  return "asetrate=44100*1.15,atempo=1/1.15,aecho=0.8:0.8:10:0.3";
    case "deep":   return "asetrate=44100*0.82,atempo=1/0.82";
    case "helium": return "asetrate=44100*1.3,atempo=1/1.3";
    default:       return null;
  }
}

// ElevenLabs enforces a per-account concurrent-request cap (3 on this plan) —
// exceeding it 429s the excess calls and fails the whole batch.
const ELEVENLABS_MAX_CONCURRENCY = 3;

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Constructed lazily (not at module load) so ELEVENLABS_API_KEY has already
// been loaded from .env by the time the client is first needed.
let elevenlabsClient: ElevenLabsClient | null = null;
function getElevenLabsClient(): ElevenLabsClient {
  if (!elevenlabsClient) {
    elevenlabsClient = new ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY });
  }
  return elevenlabsClient;
}

export function startServer(opts: {
  voicePath: string;
  outputBase: string;
  mock: boolean;
  voiceName?: string;
  port?: number;
}): void {
  queue = new JobQueueManager({
    voicePath:  opts.voicePath,
    outputBase: opts.outputBase,
    mock:       opts.mock,
    voiceName:  opts.voiceName,
  });

  const app  = express();
  const port = opts.port ?? 3000;

  app.use(express.json({ limit: '50mb' }));

  // Serve src/web directory (dashboard.html, index.html, style.css, etc.)
  app.use(express.static(WEB_DIR));

  // Expose the render/audio output directory as a scoped static route so the
  // browser can stream generated media via a relative URL instead of the
  // raw-disk-path `/files?path=` route.
  app.use("/output", express.static(opts.outputBase));

  // Expose uploaded host avatar photos.
  app.use("/public", express.static(PUBLIC_DIR));

  // Converts an absolute path under opts.outputBase into a web-safe relative
  // URL like `/output/<draftId>/voiceover.mp3`. Falls back to null if the
  // path isn't actually under the output directory.
  function toOutputUrl(absPath: string | null | undefined): string | null {
    if (!absPath) return null;
    const rel = path.relative(opts.outputBase, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return "/output/" + rel.replace(/\\/g, "/");
  }

  /* POST /api/assets/upload */
  app.post("/api/assets/upload", (req: Request, res: Response) => {
    try {
      const { filename, base64Data } = req.body as { filename?: string; base64Data?: string };
      if (!filename || !base64Data) {
        res.status(400).json({ error: "filename and base64Data are required" });
        return;
      }
      const safe    = path.basename(filename);
      const brollDir = path.resolve(__dirname, "../../assets/images/broll");
      if (!fs.existsSync(brollDir)) fs.mkdirSync(brollDir, { recursive: true });
      const raw     = base64Data.replace(/^data:[^;]+;base64,/, "");
      const buf     = Buffer.from(raw, "base64");
      fs.writeFileSync(path.join(brollDir, safe), buf);
      res.json({ success: true, message: "Asset saved successfully" });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Serve arbitrary local video files with HTTP 206 range support
  // GET /files?path=<absolute-path>
  app.get("/files", (req: Request, res: Response) => {
    try {
      const filePath = path.resolve(String(req.query["path"] ?? ""));
      if (!filePath || !fs.existsSync(filePath)) {
        res.status(404).json({ error: "file not found" });
        return;
      }

      const stat      = fs.statSync(filePath);
      const total     = stat.size;
      const rangeHdr  = req.headers["range"];

      const CONTENT_TYPES: Record<string, string> = {
        ".mp4": "video/mp4",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
      };
      const contentType = CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", contentType);

      if (rangeHdr) {
        const match = rangeHdr.match(/bytes=(\d*)-(\d*)/);
        if (!match) { res.status(416).send("Range Not Satisfiable"); return; }

        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end   = match[2] ? parseInt(match[2], 10) : total - 1;

        if (start > end || end >= total) {
          res.status(416)
            .setHeader("Content-Range", `bytes */${total}`)
            .send("Range Not Satisfiable");
          return;
        }

        const chunkSize = end - start + 1;
        res.status(206)
          .setHeader("Content-Range",  `bytes ${start}-${end}/${total}`)
          .setHeader("Content-Length", chunkSize);

        fs.createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.setHeader("Content-Length", total);
        fs.createReadStream(filePath).pipe(res);
      }
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* GET /api/jobs/render-status/:draftId */
  app.get("/api/jobs/render-status/:draftId", (req: Request, res: Response) => {
    try {
      const draftId = String(req.params.draftId);
      const draft   = draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const renderPath = draft.renderStatus === "done"
        ? toOutputUrl(path.resolve(opts.outputBase, draftId, "final_render.mp4"))
        : null;
      res.json({ renderStatus: draft.renderStatus, renderPath, renderError: draft.renderError ?? null });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/patch-timeline */
  app.post("/api/jobs/patch-timeline", async (req: Request, res: Response) => {
    try {
      const { draftId, chatCommand } = req.body as { draftId?: string; chatCommand?: string };
      if (!draftId || !chatCommand?.trim()) {
        res.status(400).json({ error: "draftId and chatCommand are required" });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }

      // 1. Interpret the chat command and identify which scene to patch
      const { targetSceneId, updatedScript } = await scriptwriter.interpretTimelinePatch(draft, chatCommand);

      // 2. Persist the updated script variant
      const activeVariantKey = Object.keys(draft.variants)[0];
      const updatedVariants  = { ...draft.variants, [activeVariantKey]: updatedScript };
      draftsDb.updateDraft(draftId, {
        variants:    updatedVariants,
        audioStatus: "generating",
      });

      // 3. Live ElevenLabs voice synthesis for the patched scene chunk —
      // written into voiceover_scenes/ under the same scene_<idx>_<sceneId>
      // naming /api/jobs/generate-voice uses, since that's what the real
      // renderer (buildRealRenderInputs) reads audio + word-timestamps from.
      const targetIdx = updatedScript.scenes.findIndex(
        (s) => String(s.sceneId) === String(targetSceneId)
      );
      const patchedScene = targetIdx === -1 ? undefined : updatedScript.scenes[targetIdx];
      const sceneText = patchedScene?.audio.text?.trim();

      const sceneAudioDir = path.resolve(opts.outputBase, draftId, "voiceover_scenes");
      if (!fs.existsSync(sceneAudioDir)) fs.mkdirSync(sceneAudioDir, { recursive: true });
      const audioPath = path.join(sceneAudioDir, `scene_${targetIdx}_${targetSceneId}.mp3`);
      const timestampPath = audioPath.replace(/\.mp3$/, ".timestamps.json");

      if (!sceneText) {
        draftsDb.updateDraft(draftId, { audioStatus: "idle" });
        res.status(400).json({ error: `scene '${targetSceneId}' has no audio text to synthesize` });
        return;
      }

      try {
        const voiceId = draft.voiceId || process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;

        // convertWithTimestamps (not plain convert) — the renderer needs real
        // per-word timing to advance subtitles/speaker/zoom during playback;
        // without it the patched scene freezes on its first frame.
        const result = await getElevenLabsClient().textToSpeech.convertWithTimestamps(
          voiceId,
          {
            text: sceneText,
            modelId: "eleven_multilingual_v2",
            outputFormat: "mp3_44100_128",
          },
          { timeoutInSeconds: 25 }
        );

        fs.writeFileSync(audioPath, Buffer.from(result.audioBase64, "base64"));

        if (result.alignment) {
          fs.writeFileSync(timestampPath, JSON.stringify({
            characters: result.alignment.characters,
            character_start_times_seconds: result.alignment.characterStartTimesSeconds,
            character_end_times_seconds: result.alignment.characterEndTimesSeconds,
          }));
        } else {
          try { fs.unlinkSync(timestampPath); } catch { /* no stale file to remove */ }
        }

        draftsDb.updateDraft(draftId, { audioStatus: "ready" });
      } catch (ttsErr) {
        // Upstream failure (e.g. credit exhaustion, rate limit, timeout) — roll back cleanly
        console.error("ElevenLabs Error Trace:", ttsErr);
        draftsDb.updateDraft(draftId, { audioStatus: "idle" });
        res.status(500).json({ error: `ElevenLabs synthesis failed: ${(ttsErr as Error).message}` });
        return;
      }

      // 4. Re-render the targeted scene chunk for real and re-stitch the final video
      const chunkPath = await renderRealVideoPatch(draftId, targetSceneId);
      const finalPath = path.resolve(opts.outputBase, draftId, "final_render.mp4");

      res.json({
        success:         true,
        targetSceneId,
        updatedScript,
        paths: {
          audioChunk:  toOutputUrl(audioPath),
          videoChunk:  toOutputUrl(chunkPath),
          finalRender: toOutputUrl(finalPath),
        },
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Shared setup for both a full render and a targeted single-scene
  // re-render: resolves the active variant, matches B-roll assets, and
  // reads back the per-scene ElevenLabs audio + word-timestamps that
  // /api/jobs/generate-voice already wrote to disk.
  function buildRealRenderInputs(draftId: string) {
    const draft = draftsDb.getDraft(draftId);
    if (!draft) throw new Error(`Draft ${draftId} not found`);
    const activeVariantKey = Object.keys(draft.variants)[0];
    const variant = draft.variants[activeVariantKey];
    if (!variant) throw new Error(`Draft ${draftId} has no script variant`);

    const outputDir = path.resolve(opts.outputBase, draftId);
    const sceneAudioDir = path.join(outputDir, "voiceover_scenes");

    // Per-scene ElevenLabs mp3s written by /api/jobs/generate-voice — reused
    // here instead of re-synthesizing audio for the render pass.
    const audioPaths = variant.scenes.map((s, idx) => path.join(sceneAudioDir, `scene_${idx}_${s.sceneId}.mp3`));
    const missing = audioPaths.find((p) => !fs.existsSync(p));
    if (missing) {
      throw new Error(`Missing per-scene voiceover audio: ${missing}. Regenerate the voiceover before rendering.`);
    }

    const rendererScenes = draftScenesToRendererScenes(variant.scenes, variant.meta.totalSeconds);
    const matchedScenes = assetMatcher.matchSceneAssets(rendererScenes);

    // Scene-keyed word-alignment data written alongside each scene's mp3 by
    // /api/jobs/generate-voice (convertWithTimestamps). Without this the
    // renderer never advances past its first frame — subtitles/speaker/zoom
    // are only driven by finding a word whose real start/end brackets the
    // current playback time. Missing files (e.g. mock mode) degrade to the
    // old frozen-first-frame behavior rather than failing the render.
    const timestamps: Record<number, unknown> = {};
    variant.scenes.forEach((s, idx) => {
      const tsPath = path.join(sceneAudioDir, `scene_${idx}_${s.sceneId}.timestamps.json`);
      if (fs.existsSync(tsPath)) {
        try {
          timestamps[s.sceneId] = JSON.parse(fs.readFileSync(tsPath, "utf8"));
        } catch {
          // corrupt/partial file — skip, that scene just won't advance
        }
      }
    });

    const narration: NarrationOutput = {
      style: variant.framework,
      lines: variant.scenes.map((s) => ({
        sceneId: s.sceneId,
        ssml: `<speak>${s.audio.text}</speak>`,
        plainText: s.audio.text,
        pace: variant.meta.targetWpm >= 150 ? "fast" : variant.meta.targetWpm <= 135 ? "slow" : "medium",
        emphasis: s.audio.emphasis,
      })),
      totalEstimatedSeconds: variant.meta.totalSeconds,
    };

    return {
      matchedScenes,
      audioPaths,
      narration,
      timestamps,
      scenesDir: path.join(outputDir, "scenes"),
      finalOutputPath: path.join(outputDir, "final_render.mp4"),
    };
  }

  async function renderRealVideo(
    draftId: string,
    renderConfig: { size?: "9:16" | "16:9"; preset?: "fast" | "hq"; remarks?: string }
  ): Promise<void> {
    const { matchedScenes, audioPaths, narration, timestamps, scenesDir, finalOutputPath } =
      buildRealRenderInputs(draftId);

    console.log(`[VIDEO RENDER] draft ${draftId} — size=${renderConfig.size ?? "9:16"} preset=${renderConfig.preset ?? "hq"}`);

    const renderer = new VideoRenderer({});
    await renderer.renderFull(matchedScenes, audioPaths, scenesDir, finalOutputPath, narration, timestamps);

    draftsDb.updateDraft(draftId, { renderStatus: "done" });
  }

  // Re-renders just the patched scene's chunk and re-stitches it with the
  // other, untouched chunks already on disk from a prior full render —
  // avoids re-rendering the whole video for a one-scene edit.
  async function renderRealVideoPatch(draftId: string, targetSceneId: string): Promise<string> {
    const { matchedScenes, audioPaths, narration, timestamps, scenesDir, finalOutputPath } =
      buildRealRenderInputs(draftId);

    const targetIdx = matchedScenes.findIndex((s) => String(s.sceneId) === String(targetSceneId));
    if (targetIdx === -1) throw new Error(`Scene ${targetSceneId} not found in draft ${draftId}`);

    if (!fs.existsSync(scenesDir)) fs.mkdirSync(scenesDir, { recursive: true });

    const renderer = new VideoRenderer({});
    const targetChunkPath = path.join(scenesDir, `scene_${matchedScenes[targetIdx].sceneId}.mp4`);
    await renderer.renderSceneChunk(
      matchedScenes[targetIdx], audioPaths[targetIdx], targetChunkPath, narration, timestamps, matchedScenes
    );

    const scenePaths = matchedScenes.map((s) => path.join(scenesDir, `scene_${s.sceneId}.mp4`));
    const missingChunk = scenePaths.find((p) => !fs.existsSync(p));
    if (missingChunk) {
      throw new Error(`Missing rendered chunk '${missingChunk}' — run a full render before patching individual scenes.`);
    }

    await renderer.concatScenes(scenePaths, scenesDir, finalOutputPath);
    draftsDb.updateDraft(draftId, { renderStatus: "done" });
    return targetChunkPath;
  }

  /* POST /api/jobs/render-video */
  app.post("/api/jobs/render-video", (req: Request, res: Response) => {
    try {
      const { draftId, size, preset, remarks } = req.body as {
        draftId?: string;
        size?: "9:16" | "16:9";
        preset?: "fast" | "hq";
        remarks?: string;
      };
      if (!draftId) {
        res.status(400).json({ error: "draftId is required" });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      if (draft.renderStatus !== "ready_to_render") {
        res.status(409).json({ error: `renderStatus is '${draft.renderStatus}', must be 'ready_to_render'` });
        return;
      }

      console.log("[VIDEO RENDER OVERRIDE REMARKS]:", remarks);

      draftsDb.updateDraft(draftId, { renderStatus: "rendering", renderError: null });

      renderRealVideo(draftId, { size, preset, remarks }).catch((err) => {
        console.error("[VIDEO RENDER CRASH]:", err);
        draftsDb.updateDraft(draftId, { renderStatus: "failed", renderError: (err as Error).message });
      });

      res.status(202).json({ success: true, message: "Master rendering pipeline engaged", renderStatus: "rendering" });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/configure-visuals */
  app.post("/api/jobs/configure-visuals", (req: Request, res: Response) => {
    try {
      const { draftId, styleType, avatarId, themeColors } = req.body as {
        draftId?: string;
        styleType?: string;
        avatarId?: string | null;
        themeColors?: string[];
      };

      if (!draftId || !styleType || !Array.isArray(themeColors)) {
        res.status(400).json({ error: "draftId, styleType, and themeColors are required" });
        return;
      }

      const VALID_STYLES = ["whiteboard", "explainer", "cinematic"] as const;
      if (!VALID_STYLES.includes(styleType as (typeof VALID_STYLES)[number])) {
        res.status(400).json({ error: `styleType must be one of: ${VALID_STYLES.join(", ")}` });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }

      const updated = draftsDb.updateDraft(draftId, {
        visualConfig: {
          styleType: styleType as "whiteboard" | "explainer" | "cinematic",
          avatarId: avatarId ?? null,
          themeColors,
        },
        renderStatus: "ready_to_render",
        renderError: null,
      });

      if (!updated) {
        res.status(500).json({ error: "failed to persist visual config" });
        return;
      }

      res.json({ success: true, message: "Visual staging parameters locked down", status: "ready_to_render" });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/generate-voice */
  app.post("/api/jobs/generate-voice", (req: Request, res: Response) => {
    try {
      console.log("[VOICEOVER TRACE] 1. request received, body:", req.body);

      const { draftId, variantId, voiceId: requestedVoiceId, force, vocalFx } = req.body as {
        draftId?: string;
        variantId?: string;
        voiceId?: string;
        force?: boolean;
        vocalFx?: string;
      };
      if (!draftId || !variantId) {
        res.status(400).json({ error: "draftId and variantId are required" });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      const variant = draft.variants[variantId];
      if (!variant) {
        res.status(400).json({ error: `no variant '${variantId}' in draft` });
        return;
      }

      if (!force && draft.audioStatus === "ready" && draft.audioPath && fs.existsSync(draft.audioPath)) {
        res.json({ success: true, cached: true, audioStatus: "ready", audioPath: toOutputUrl(draft.audioPath) });
        return;
      }

      const voiceId = requestedVoiceId || draft.voiceId;
      if (!voiceId) {
        res.status(400).json({
          error: "voiceId is required",
          detail: "Upload a cloned voice sample or select a stock voice before generating a voiceover.",
        });
        return;
      }

      if (!opts.mock && process.env.ELEVENLABS_API_KEY !== "mock_mode") {
        const emptyScene = variant.scenes.find((s) => !s.audio.text?.trim());
        if (emptyScene) {
          res.status(400).json({ error: `scene '${emptyScene.sceneId}' has no audio text to synthesize` });
          return;
        }
      }

      draftsDb.updateDraft(draftId, { audioStatus: "generating", audioPath: null, voiceId });

      const outputDir = path.resolve(opts.outputBase, draftId);
      const audioPath = path.join(outputDir, "voiceover.mp3");

      const vocalFxFilter = buildVocalFxFilter(vocalFx);

      void (async () => {
        try {
          if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

          if (opts.mock || process.env.ELEVENLABS_API_KEY === "mock_mode") {
            // Audible 440Hz tone (not blank silence) so mock playback is
            // actually verifiable on the dashboard timeline player.
            const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
            const durationSeconds = Math.max(1, Math.round(variant.meta.totalSeconds));
            const fxArgs = vocalFxFilter ? ` -af "${vocalFxFilter}"` : "";
            execSync(
              `"${FFMPEG}" -y -f lavfi -i "sine=frequency=440:duration=${durationSeconds}"${fxArgs} -q:a 9 -acodec libmp3lame "${audioPath}"`,
              { stdio: "pipe" }
            );
          } else {
            // Fire per-scene ElevenLabs requests concurrently (bounded to the
            // account's concurrency cap) instead of one giant sequential call —
            // keeps generation well under the frontend's 60s poll timeout even
            // for long scripts, without tripping ElevenLabs' 429 rate limit.
            const sceneDir = path.join(outputDir, "voiceover_scenes");
            if (!fs.existsSync(sceneDir)) fs.mkdirSync(sceneDir, { recursive: true });

            const scenePaths = await mapWithConcurrency(
              variant.scenes,
              ELEVENLABS_MAX_CONCURRENCY,
              async (scene, idx) => {
                const scenePath = path.join(sceneDir, `scene_${idx}_${scene.sceneId}.mp3`);

                let sceneVoiceId = voiceId;
                if (scene.speakerId === "host_A" && process.env.ELEVENLABS_VOICE_A) {
                  sceneVoiceId = process.env.ELEVENLABS_VOICE_A;
                } else if (scene.speakerId === "host_B" && process.env.ELEVENLABS_VOICE_B) {
                  sceneVoiceId = process.env.ELEVENLABS_VOICE_B;
                }

                // convertWithTimestamps (not plain convert) — the renderer needs
                // real per-word timing to advance subtitles/speaker/zoom during
                // playback; without it every scene freezes on its first frame.
                console.log(`[VOICEOVER TRACE] 2. scene ${scene.sceneId}: calling ElevenLabs textToSpeech.convertWithTimestamps`);
                const result = await getElevenLabsClient().textToSpeech.convertWithTimestamps(
                  sceneVoiceId,
                  {
                    text: scene.audio.text,
                    modelId: "eleven_multilingual_v2",
                    outputFormat: "mp3_44100_128",
                  },
                  { timeoutInSeconds: 25 }
                );

                fs.writeFileSync(scenePath, Buffer.from(result.audioBase64, "base64"));

                if (result.alignment) {
                  const timestampPath = scenePath.replace(/\.mp3$/, ".timestamps.json");
                  fs.writeFileSync(timestampPath, JSON.stringify({
                    characters: result.alignment.characters,
                    character_start_times_seconds: result.alignment.characterStartTimesSeconds,
                    character_end_times_seconds: result.alignment.characterEndTimesSeconds,
                  }));
                }

                console.log(`[VOICEOVER TRACE] 4. scene ${scene.sceneId}: wrote ${scenePath}`);
                return scenePath;
              }
            );

            const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
            const listPath = path.join(sceneDir, "concat_list.txt");
            const listContents = scenePaths.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n");
            fs.writeFileSync(listPath, listContents + "\n", "utf8");
            const concatArgs = vocalFxFilter
              ? `-af "${vocalFxFilter}" -c:a libmp3lame`
              : "-c copy";
            execSync(
              `"${FFMPEG}" -y -f concat -safe 0 -i "${listPath}" ${concatArgs} "${audioPath}"`,
              { stdio: "pipe" }
            );
          }

          draftsDb.updateDraft(draftId, { audioStatus: "ready", audioPath });
        } catch (err) {
          console.error("ElevenLabs Error Trace:", err);
          draftsDb.updateDraft(draftId, { audioStatus: "idle", audioPath: null });
        }
      })();

      console.log("[VOICEOVER TRACE] 5. sending initial response, draftId:", draftId);
      res.status(202).json({ success: true, message: "Voice generation initiated", audioStatus: "generating" });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* GET /api/jobs/audio-status/:draftId */
  app.get("/api/jobs/audio-status/:draftId", (req: Request, res: Response) => {
    try {
      const draftId = String(req.params.draftId);
      const draft   = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      res.json({ audioStatus: draft.audioStatus ?? "idle", audioPath: toOutputUrl(draft.audioPath) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* GET /api/jobs/draft/:id */
  app.get("/api/jobs/draft/:id", (req: Request, res: Response) => {
    try {
      const draft = draftsDb.getDraft(String(req.params.id));
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      res.json({ ...draft, audioPath: toOutputUrl(draft.audioPath) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/revise-script */
  app.post("/api/jobs/revise-script", async (req: Request, res: Response) => {
    try {
      const { draftId, feedbackText, activeTab } = req.body as {
        draftId?: string;
        feedbackText?: string;
        activeTab?: string;
      };
      if (!draftId || !feedbackText || !activeTab) {
        res.status(400).json({ error: "draftId, feedbackText, and activeTab are required" });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }

      const currentScript = draft.variants[activeTab];
      if (!currentScript) {
        res.status(400).json({ error: `no variant '${activeTab}' in draft` });
        return;
      }

      const revised = await scriptwriter.reviseScript(currentScript, feedbackText, activeTab);

      const updatedVariants = { ...draft.variants, [activeTab]: revised };
      const updated = draftsDb.updateDraft(draftId, { variants: updatedVariants });
      if (!updated) {
        res.status(500).json({ error: "failed to persist revised draft" });
        return;
      }

      res.json({ draftId, variantId: activeTab, script: revised });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/draft-script */
  app.post("/api/jobs/draft-script", async (req: Request, res: Response) => {
    try {
      const { researchText, draftId } = req.body as { researchText?: string; draftId?: string };
      if (!researchText || typeof researchText !== "string" || !researchText.trim()) {
        res.status(400).json({ error: "researchText is required" });
        return;
      }

      if (draftId) {
        const existing = draftsDb.getDraft(draftId);
        if (existing && existing.variants && Object.keys(existing.variants).length > 0) {
          res.json(existing);
          return;
        }
      }

      const { topic, variants } = await scriptwriter.generateVariants(researchText);
      const draft = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        topic,
        variants,
      };
      draftsDb.saveDraft(draft);
      res.json(draft);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/upload-research */
  app.post(
    "/api/jobs/upload-research",
    researchUpload.single("file"),
    async (req: Request, res: Response) => {
      const file = req.file;
      try {
        if (!file) {
          res.status(400).json({ error: "file is required" });
          return;
        }

        const { draftId } = req.body as { draftId?: string };
        if (draftId) {
          const existing = draftsDb.getDraft(draftId);
          if (existing && existing.variants && Object.keys(existing.variants).length > 0) {
            res.json(existing);
            return;
          }
        }

        const ext = path.extname(file.originalname).toLowerCase();
        let researchText = "";

        if (ext === ".pdf") {
          const parser = new PDFParse({ data: fs.readFileSync(file.path) });
          const result = await parser.getText();
          await parser.destroy();
          researchText = result.text;
        } else if (ext === ".docx") {
          const result = await mammoth.extractRawText({ path: file.path });
          researchText = result.value;
        } else {
          res.status(400).json({ error: "unsupported file type — use .pdf or .docx" });
          return;
        }

        if (!researchText.trim()) {
          res.status(400).json({ error: "no extractable text found in document" });
          return;
        }

        const { topic, variants } = await scriptwriter.generateVariants(researchText);
        const draft = {
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          topic,
          variants,
        };
        draftsDb.saveDraft(draft);
        res.json(draft);
      } catch (err) {
        console.error("[upload-research]", err);
        res.status(500).json({ error: (err as Error).message });
      } finally {
        if (file) fs.unlink(file.path, () => {});
      }
    }
  );

  /* POST /api/jobs/upload-voice */
  app.post(
    "/api/jobs/upload-voice",
    voiceUpload.single("file"),
    async (req: Request, res: Response) => {
      const file = req.file;
      try {
        if (!file) {
          res.status(400).json({ error: "file is required" });
          return;
        }

        const ext = path.extname(file.originalname).toLowerCase();
        if (![".mp3", ".wav", ".m4a"].includes(ext)) {
          res.status(400).json({ error: "unsupported file type — use .mp3, .wav, or .m4a" });
          return;
        }

        const { draftId, name } = req.body as { draftId?: string; name?: string };
        if (draftId && !draftsDb.getDraft(draftId)) {
          res.status(404).json({ error: "draft not found" });
          return;
        }

        // ElevenLabs prefers standard mp3 — normalize non-mp3 uploads (e.g. .m4a)
        // before cloning so oddball container/codec combos don't fail the clone.
        let clonePath = file.path;
        if (ext !== ".mp3") {
          const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
          clonePath = `${file.path}.normalized.mp3`;
          execSync(
            `"${FFMPEG}" -y -i "${file.path}" -codec:a libmp3lame -b:a 192k "${clonePath}"`,
            { stdio: "pipe" }
          );
        }

        const cloneStream = fs.createReadStream(clonePath);
        try {
          const cloned = await getElevenLabsClient().voices.ivc.create(
            {
              name: name || `Custom-User-Voice-${Date.now()}`,
              files: [{ data: cloneStream, filename: "voice.mp3", contentType: "audio/mpeg" }],
            },
            { timeoutInSeconds: 25 }
          );

          if (draftId) {
            draftsDb.updateDraft(draftId, { voiceId: cloned.voiceId, customVoiceId: cloned.voiceId });
          }

          res.json({ success: true, voiceId: cloned.voiceId });
        } catch (cloneErr) {
          cloneStream.destroy();
          throw cloneErr;
        } finally {
          if (clonePath !== file.path) fs.unlink(clonePath, () => {});
        }
      } catch (err) {
        console.error("ElevenLabs Error Trace:", err);
        console.error("[ELEVENLABS API CRASH DETAILED LOG]:", JSON.stringify(err, null, 2));
        if (err && typeof err === "object" && "response" in err) {
          console.error("[ELEVENLABS RAW HTTP DATA]:", (err as any).response?.data || (err as any).response);
        }
        res.status(500).json({
          error: "Voice cloning failed",
          detail: (err as Error).message,
        });
      } finally {
        if (file) fs.unlink(file.path, () => {});
      }
    }
  );

  /* POST /api/avatars/upload */
  app.post(
    "/api/avatars/upload",
    avatarUpload.single("file"),
    (req: Request, res: Response) => {
      try {
        const file = req.file;
        const { host } = req.body as { host?: string };

        if (!file) {
          res.status(400).json({ error: "file is required" });
          return;
        }
        if (host !== "A" && host !== "B") {
          res.status(400).json({ error: "host must be 'A' or 'B'" });
          return;
        }
        const ext = path.extname(file.originalname).toLowerCase();
        if (![".jpg", ".jpeg", ".png"].includes(ext)) {
          res.status(400).json({ error: "unsupported file type — use .jpg, .jpeg, or .png" });
          return;
        }

        const targetPath = path.join(AVATAR_DIR, `host_${host}.png`);
        fs.writeFileSync(targetPath, file.buffer);

        res.json({ success: true, url: `/public/assets/avatars/host_${host}.png` });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  /* GET /api/avatars/local-cartoons */
  app.get("/api/avatars/local-cartoons", async (_req: Request, res: Response) => {
    try {
      const entries = await fs.promises.readdir(CARTOON_DIR);
      const files = entries.filter((f) => [".png", ".jpg", ".jpeg", ".webp"].includes(path.extname(f).toLowerCase()));
      res.json({ files });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/avatars/map-local */
  app.post("/api/avatars/map-local", async (req: Request, res: Response) => {
    try {
      const { speakerId, filename } = req.body as { speakerId?: string; filename?: string };
      if (speakerId !== "host_A" && speakerId !== "host_B") {
        res.status(400).json({ error: "speakerId must be 'host_A' or 'host_B'" });
        return;
      }
      if (!filename) {
        res.status(400).json({ error: "filename is required" });
        return;
      }

      const safeName = path.basename(filename);
      const sourcePath = path.join(CARTOON_DIR, safeName);
      if (path.dirname(sourcePath) !== CARTOON_DIR || !fs.existsSync(sourcePath)) {
        res.status(404).json({ error: "cartoon asset not found" });
        return;
      }

      const targetPath = path.join(AVATAR_DIR, `${speakerId}.png`);
      await fs.promises.copyFile(sourcePath, targetPath);

      res.json({ success: true, url: `/public/assets/avatars/${speakerId}.png` });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/avatars/animate-real — Sync.so lip-sync (replaces deprecated D-ID pipeline) */
  app.post("/api/avatars/animate-real", async (req: Request, res: Response) => {
    try {
      const { draftId, host } = req.body as { draftId?: string; host?: "A" | "B" };
      if (!draftId) {
        res.status(400).json({ error: "draftId is required" });
        return;
      }
      const hostLabel = host === "B" ? "B" : "A";

      const syncApiKey = process.env.SYNC_API_KEY;
      if (!syncApiKey) {
        res.status(500).json({ error: "SYNC_API_KEY must be set in .env to use Sync.so animation." });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      if (!draft.audioPath || !fs.existsSync(draft.audioPath)) {
        res.status(409).json({ error: "Voiceover must be generated before animating." });
        return;
      }
      const avatarPath = path.join(AVATAR_DIR, `host_${hostLabel}.png`);
      if (!fs.existsSync(avatarPath)) {
        res.status(409).json({ error: `Upload a photo for host ${hostLabel} before animating.` });
        return;
      }

      const authHeader = { "x-api-key": syncApiKey };

      const form = new FormData();
      form.append("model", "sync-3");
      form.append("input[0][type]", "image");
      form.append("input[0][file]", new Blob([fs.readFileSync(avatarPath)], { type: "image/png" }), `host_${hostLabel}.png`);
      form.append("input[1][type]", "audio");
      form.append("input[1][file]", new Blob([fs.readFileSync(draft.audioPath)], { type: "audio/mpeg" }), "voiceover.mp3");

      let created: { id?: string };
      try {
        const createRes = await fetch(`${SYNC_API_BASE}/generate`, {
          method: "POST",
          headers: authHeader,
          body: form,
        });
        if (!createRes.ok) {
          console.error("[SYNC.SO CREATE ERROR]:", createRes.status, await createRes.text());
          res.status(502).json({ error: "Sync Labs failed" });
          return;
        }
        created = await createRes.json();
      } catch (gatewayErr) {
        console.error("[SYNC.SO GATEWAY ERROR]:", gatewayErr);
        res.status(502).json({ error: "Sync Labs failed" });
        return;
      }
      const jobId = created.id as string;

      const POLL_INTERVAL_MS = 2500;
      const MAX_POLL_ATTEMPTS = 120; // ~5 minute ceiling

      let outputUrl: string | null = null;
      for (let attempts = 0; attempts < MAX_POLL_ATTEMPTS; attempts++) {
        await sleep(POLL_INTERVAL_MS);

        const statusRes  = await fetch(`${SYNC_API_BASE}/generate/${jobId}`, { headers: authHeader });
        const statusData = await statusRes.json();

        if (statusData.status === "COMPLETED") {
          outputUrl = statusData.outputUrl as string;
          break;
        } else if (statusData.status === "FAILED" || statusData.status === "REJECTED") {
          throw new Error(`Sync.so generation failed: ${JSON.stringify(statusData)}`);
        }
      }
      if (!outputUrl) throw new Error("Sync.so generation polling timed out");

      const videoRes = await fetch(outputUrl);
      if (!videoRes.ok || !videoRes.body) throw new Error("failed to download synced video");

      const fileName = `${draftId}_host${hostLabel}.mp4`;
      const destPath  = path.join(SYNC_OUTPUT_DIR, fileName);
      await streamPipeline(
        Readable.fromWeb(videoRes.body as import("node:stream/web").ReadableStream<Uint8Array>),
        fs.createWriteStream(destPath)
      );

      res.json({ success: true, videoUrl: `/public/output/${fileName}` });
    } catch (err) {
      console.error("[SYNC.SO ANIMATE ERROR]:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs */
  app.post("/api/jobs", (req: Request, res: Response) => {
    try {
      const { topic } = req.body as { topic?: string };
      if (!topic) {
        res.status(400).json({ error: "topic is required" });
        return;
      }
      const id = queue!.addJob(topic);
      res.status(201).json({ id });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* GET /api/jobs */
  app.get("/api/jobs", (_req: Request, res: Response) => {
    try {
      res.json(queue!.allJobs());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* GET /api/jobs/:id */
  app.get("/api/jobs/:id", (req: Request, res: Response) => {
    try {
      const id  = String(req.params.id);
      const job = queue!.getJob(id);
      if (!job) {
        res.status(404).json({ error: "job not found" });
        return;
      }
      res.json(job);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* DELETE /api/jobs/:id */
  app.delete("/api/jobs/:id", async (req: Request, res: Response) => {
    try {
      const id       = String(req.params.id);
      const cancelled = await queue!.cancelJob(id);
      if (!cancelled) {
        res.status(400).json({ error: "Job cannot be cancelled (already completed, failed, or not found)" });
        return;
      }
      res.json({ status: "cancelled", id });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/:id/publish */
  app.post("/api/jobs/:id/publish", async (req: Request, res: Response) => {
    try {
      const id       = String(req.params.id);
      const platform = String((req.body as { platform?: string }).platform ?? "youtube") as
        "youtube" | "instagram" | "x";

      const job = queue!.getJob(id);
      if (!job) {
        res.status(404).json({ error: "job not found" });
        return;
      }
      if (job.status !== "completed") {
        res.status(409).json({ error: `job is '${job.status}', must be 'completed' to publish` });
        return;
      }

      queue!.updateJob(id, { status: "publishing", progress: `publishing to ${platform}` });

      const publisher = new PublisherAgent();
      const metadata  = publisher.generateMetadata(job.topic, "", platform);

      // Simulate async network upload
      setTimeout(() => {
        queue!.updateJob(id, {
          status:            "published",
          progress:          `published to ${platform}`,
          publishedMetadata: { platform, ...metadata },
        });
      }, 2000);

      res.json({ status: "publishing", platform, metadata });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.listen(port, () => {
    console.log(`\nVideo Gen server ready`);
    console.log(`  Dashboard → http://localhost:${port}/dashboard.html`);
    console.log(`  API       → http://localhost:${port}/api/jobs\n`);
  });
}

// Allow this file to be run directly (`ts-node src/server/index.ts`) as its
// own entry point, matching the `dev` npm script.
if (require.main === module) {
  const args  = process.argv.slice(2);
  const mock  = args.includes("--mock");
  const getArg = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
  };

  startServer({
    voicePath:  path.resolve(getArg("--voice") ?? "./samples/my-voice.mp3"),
    outputBase: path.resolve(getArg("--output") ?? "./output"),
    mock,
    voiceName:  getArg("--voice-name") ?? "my-voice",
  });
}
