import path from "path";
import fs from "fs";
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
import { ScriptwriterAgent } from "../agents/scriptWriter";
import { DraftsDB } from "../pipeline/db";
import { MasterCompiler } from "../pipeline/compiler";

const WEB_DIR = path.resolve(__dirname, "../web");
const RESEARCH_UPLOAD_DIR = path.resolve(__dirname, "../../uploads/research");
if (!fs.existsSync(RESEARCH_UPLOAD_DIR)) fs.mkdirSync(RESEARCH_UPLOAD_DIR, { recursive: true });

const researchUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, RESEARCH_UPLOAD_DIR),
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname)}`),
  }),
});

let queue: JobQueueManager | null = null;
const draftsDb = new DraftsDB();
const scriptwriter = new ScriptwriterAgent();
const DEFAULT_VOICE_ID = "JBFqNCbsd6RMKjVDRZzb";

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

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", "video/mp4");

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
        ? path.resolve(process.cwd(), "output", draftId, "final_render.mp4")
        : null;
      res.json({ renderStatus: draft.renderStatus, renderPath });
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

      // 3. Live ElevenLabs voice synthesis for the patched scene chunk
      const patchedScene = updatedScript.scenes.find(
        (s) => String(s.sceneId) === String(targetSceneId)
      );
      const sceneText = patchedScene?.audio.text?.trim();

      const audioDir  = path.resolve(process.cwd(), "output", draftId);
      if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
      const audioPath = path.join(audioDir, `chunk_${targetSceneId}.mp3`);

      if (!sceneText) {
        draftsDb.updateDraft(draftId, { audioStatus: "idle" });
        res.status(400).json({ error: `scene '${targetSceneId}' has no audio text to synthesize` });
        return;
      }

      try {
        const voiceId = process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;
        const audioStream = await getElevenLabsClient().textToSpeech.convert(voiceId, {
          text: sceneText,
          modelId: "eleven_multilingual_v2",
          outputFormat: "mp3_44100_128",
        });

        await streamPipeline(
          Readable.fromWeb(audioStream as import("node:stream/web").ReadableStream<Uint8Array>),
          fs.createWriteStream(audioPath)
        );
        draftsDb.updateDraft(draftId, { audioStatus: "ready" });
      } catch (ttsErr) {
        // Upstream failure (e.g. credit exhaustion, rate limit, network) — roll back cleanly
        draftsDb.updateDraft(draftId, { audioStatus: "idle" });
        res.status(502).json({ error: `ElevenLabs synthesis failed: ${(ttsErr as Error).message}` });
        return;
      }

      // 4. Re-render the targeted visual chunk and re-concatenate
      const finalPath = await MasterCompiler.compileJob(draftId, targetSceneId);

      const chunkPath = path.resolve(
        process.cwd(), "output", draftId, "chunks", `${targetSceneId}.mp4`
      );
      const chunksListPath = path.resolve(process.cwd(), "output", draftId, "chunks_list.txt");

      res.json({
        success:         true,
        targetSceneId,
        updatedScript,
        paths: {
          audioChunk:  audioPath,
          videoChunk:  chunkPath,
          chunksList:  chunksListPath,
          finalRender: finalPath,
        },
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /* POST /api/jobs/render-video */
  app.post("/api/jobs/render-video", (req: Request, res: Response) => {
    try {
      const { draftId } = req.body as { draftId?: string };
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

      draftsDb.updateDraft(draftId, { renderStatus: "rendering" });

      MasterCompiler.compileJob(draftId).catch(() => {
        draftsDb.updateDraft(draftId, { renderStatus: "ready_to_render" });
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
      const { draftId, variantId } = req.body as { draftId?: string; variantId?: string };
      if (!draftId || !variantId) {
        res.status(400).json({ error: "draftId and variantId are required" });
        return;
      }

      const draft = draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      if (!draft.variants[variantId]) {
        res.status(400).json({ error: `no variant '${variantId}' in draft` });
        return;
      }

      draftsDb.updateDraft(draftId, { audioStatus: "generating", audioPath: null });

      const outputDir = path.resolve(opts.outputBase, draftId);
      setTimeout(() => {
        try {
          if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
          const audioPath = path.join(outputDir, "voiceover.mp3");
          // Minimal valid MP3 header (ID3v2 + silent frame) as placeholder
          const silentMp3 = Buffer.from(
            "494433030000000000" +           // ID3v2.3 header, no tags
            "fffb9000" +                      // MP3 frame header (MPEG1, Layer3, 128kbps)
            "0".repeat(208),                  // silent frame payload
            "hex"
          );
          fs.writeFileSync(audioPath, silentMp3);
          draftsDb.updateDraft(draftId, { audioStatus: "ready", audioPath });
        } catch {
          draftsDb.updateDraft(draftId, { audioStatus: "idle", audioPath: null });
        }
      }, 15_000);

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
      res.json({ audioStatus: draft.audioStatus ?? "idle", audioPath: draft.audioPath ?? null });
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
      const { researchText } = req.body as { researchText?: string };
      if (!researchText || typeof researchText !== "string" || !researchText.trim()) {
        res.status(400).json({ error: "researchText is required" });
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
        res.status(500).json({ error: (err as Error).message });
      } finally {
        if (file) fs.unlink(file.path, () => {});
      }
    }
  );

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
