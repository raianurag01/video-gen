import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { randomUUID } from "crypto";
import { z } from "zod";
import { MediaStore, type MediaAsset } from "../../pipeline/mediaStore";
import {
  probeMedia,
  generateProxy,
  generateThumbnails,
  detectSceneChanges,
} from "../../services/mediaProbe";
import { transcribeMedia } from "../../services/transcribe";
import {
  resolveTimecode,
  findPhrase,
  findSilences,
  sentenceBoundaries,
  speakerTurns,
  TimecodeSpecSchema,
} from "../../pipeline/transcript";
import { logger } from "../../core/logger";
import { MomentExtractorAgent } from "../../agents/momentExtractor";
import { refineMoments, type Moment } from "../../pipeline/moments";
import type { Platform } from "../../pipeline/platformSpec";
import type { Segment, Timeline } from "../../pipeline/timeline";
import { reframeVideo, centerDetector, geminiVisionDetector } from "../../services/reframe";
import { withSpendScope } from "../../core/spendScope";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";

export const MEDIA_UPLOAD_DIR = path.resolve(__dirname, "../../../uploads/media");
export const MEDIA_DERIVED_DIR = path.resolve(__dirname, "../../../uploads/media/derived");

const ALLOWED_EXT = /\.(mp4|mov|webm|mkv|m4v|avi|mp3|wav|m4a|aac|jpg|jpeg|png|webp|bmp|tiff?|heic|heif)$/i;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      if (!fs.existsSync(MEDIA_UPLOAD_DIR)) fs.mkdirSync(MEDIA_UPLOAD_DIR, { recursive: true });
      cb(null, MEDIA_UPLOAD_DIR);
    },
    // Never trust the client filename on disk — it is echoed back as
    // originalName for humans, but the stored path is a uuid we control.
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_EXT.test(file.originalname)) {
      cb(new Error(`unsupported media type: ${path.extname(file.originalname) || "(none)"}`));
      return;
    }
    cb(null, true);
  },
});

/**
 * Ledger id for paid work on an uploaded video. It has no draft yet, so its
 * calls are booked, and capped, under the asset instead of under nothing.
 */
export function mediaSpendId(assetId: string): string {
  return `media:${assetId}`;
}

export function createMediaRoutes(): Router {
  const router = Router();
  const store = new MediaStore();
  // Transcription runs in this process, so the in-flight set lives here too;
  // a restart ends the job and the claim with it.
  const transcribing = new Set<string>();
  const momentExtractor = new MomentExtractorAgent();

  /**
   * Everything after the upload itself — probe, proxy, thumbnails, scene
   * detection. Runs in the background because a long clip takes a while and the
   * client should not hold a socket open for it. Transcription is a separate,
   * explicit step: it costs money.
   */
  async function ingest(assetId: string): Promise<void> {
    const asset = store.get(assetId);
    if (!asset) return;
    const derivedDir = path.join(MEDIA_DERIVED_DIR, assetId);

    try {
      const info = probeMedia(asset.srcPath);
      store.update(assetId, { info });

      const proxyPath = await generateProxy(asset.srcPath, path.join(derivedDir, "proxy.mp4"));
      const thumbnailPaths = await generateThumbnails(asset.srcPath, path.join(derivedDir, "thumbs"), {
        count: 12,
        durationSeconds: info.durationSeconds,
      });

      // Non-fatal: scene detection is a nice-to-have, and it decodes the whole
      // file, so a codec ffmpeg dislikes should not fail the whole ingest.
      let sceneChanges: number[] = [];
      try {
        sceneChanges = await detectSceneChanges(asset.srcPath);
      } catch (err) {
        logger.warn({ assetId, error: (err as Error).message }, "Scene detection failed (non-fatal)");
      }

      store.update(assetId, { proxyPath, thumbnailPaths, sceneChanges, status: "ready", error: null });
      logger.info(
        { assetId, duration: info.durationSeconds, scenes: sceneChanges.length },
        "Media ingest complete"
      );
    } catch (err) {
      logger.error({ assetId, error: (err as Error).message }, "Media ingest failed");
      store.update(assetId, { status: "failed", error: (err as Error).message });
    }
  }

  // POST /api/media/upload
  router.post("/upload", upload.single("media"), (req: Request, res: Response, next: NextFunction) => {
    try {
      const file = req.file;
      if (!file) { res.status(400).json({ error: "no file uploaded (field name must be 'media')" }); return; }

      const asset: MediaAsset = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        originalName: file.originalname,
        srcPath: path.resolve(file.path),
        status: "ingesting",
        error: null,
        info: null,
        proxyPath: null,
        thumbnailPaths: [],
        sceneChanges: [],
        transcript: null,
      };
      store.save(asset);

      void ingest(asset.id);
      res.status(202).json({ id: asset.id, status: asset.status, originalName: asset.originalName });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/media  — recent assets, without the bulky transcript payload
  router.get("/", (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(store.list().map((a) => ({
        id: a.id,
        originalName: a.originalName,
        status: a.status,
        info: a.info,
        hasTranscript: !!a.transcript,
        createdAt: a.createdAt,
      })));
    } catch (err) {
      next(err);
    }
  });

  // GET /api/media/:id
  router.get("/:id", (req: Request, res: Response, next: NextFunction) => {
    try {
      const asset = store.get(String(req.params.id));
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      res.json(asset);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/media/:id/transcribe
  router.post("/:id/transcribe", validate(Bodies.transcribe), (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const asset = store.get(id);
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      if (asset.transcript && req.body?.force !== true) {
        res.json({ id, cached: true, words: asset.transcript.words.length });
        return;
      }

      // Claimed before the 202 with no await in between, so a second submit
      // sees the first and cannot bill the same transcription twice.
      if (transcribing.has(id)) {
        res.status(409).json({ error: "a transcription is already in flight for this media" });
        return;
      }
      transcribing.add(id);

      const { diarize, languageCode } = (req.body ?? {}) as { diarize?: boolean; languageCode?: string };
      res.status(202).json({ id, status: "transcribing" });

      void (async () => {
        try {
          const transcript = await withSpendScope({ id: mediaSpendId(id) }, () => transcribeMedia(asset.srcPath, {
            workDir: path.join(MEDIA_DERIVED_DIR, id),
            diarize: diarize ?? true,
            languageCode,
          }));
          store.update(id, { transcript });
        } catch (err) {
          logger.error({ id, error: (err as Error).message }, "Transcription failed");
          store.update(id, { error: `transcription failed: ${(err as Error).message}` });
        } finally {
          transcribing.delete(id);
        }
      })();
    } catch (err) {
      next(err);
    }
  });

  // POST /api/media/:id/resolve-timecode
  // "after he mentions the pricing change" -> 42.317
  router.post("/:id/resolve-timecode", (req: Request, res: Response, next: NextFunction) => {
    try {
      const asset = store.get(String(req.params.id));
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      if (!asset.transcript) {
        res.status(409).json({ error: "media has no transcript yet — POST /transcribe first" });
        return;
      }
      const parsed = TimecodeSpecSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid timecode spec", detail: parsed.error.issues });
        return;
      }
      try {
        res.json(resolveTimecode(asset.transcript, parsed.data));
      } catch (err) {
        // A phrase that is not in the transcript is the caller's problem to fix,
        // not a server fault — and an agent can act on 422 + the message.
        res.status(422).json({ error: (err as Error).message });
      }
    } catch (err) {
      next(err);
    }
  });

  // GET /api/media/:id/cut-points — boundaries, silences, scene changes, turns
  router.get("/:id/cut-points", (req: Request, res: Response, next: NextFunction) => {
    try {
      const asset = store.get(String(req.params.id));
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      const tr = asset.transcript;
      res.json({
        sceneChanges: asset.sceneChanges,
        sentenceBoundaries: tr ? sentenceBoundaries(tr) : [],
        silences: tr ? findSilences(tr) : [],
        speakerTurns: tr ? speakerTurns(tr) : [],
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/media/:id/search?q=...
  router.get("/:id/search", (req: Request, res: Response, next: NextFunction) => {
    try {
      const asset = store.get(String(req.params.id));
      if (!asset?.transcript) { res.status(404).json({ error: "media or transcript not found" }); return; }
      const q = String(req.query["q"] ?? "");
      const matches = [];
      let from = 0;
      // Walk forward past each hit so repeated phrases are all reported.
      for (let i = 0; i < 50; i++) {
        const m = findPhrase(asset.transcript, q, from);
        if (!m) break;
        matches.push(m);
        from = m.end + 0.001;
      }
      res.json({ query: q, matches });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/media/:id/moments — find the clippable passages
  router.post("/:id/moments", validate(Bodies.moments), (req: Request, res: Response, next: NextFunction) => {
    try {
      const asset = store.get(String(req.params.id));
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      if (!asset.transcript) {
        res.status(409).json({ error: "media has no transcript yet — POST /transcribe first" });
        return;
      }
      const { platform, maxResults, prompt } = (req.body ?? {}) as { platform?: Platform; maxResults?: number; prompt?: string };

      withSpendScope({ id: mediaSpendId(asset.id) }, () => momentExtractor.extract(asset.transcript!, { platform, maxResults, prompt }))
        .then((moments) => res.json({ id: asset.id, platform: platform ?? "general", moments }))
        .catch(next);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/media/:id/to-timeline
  // The bridge: an ingested clip (optionally a single extracted moment) becomes
  // a real, renderable timeline in one call. Without this, ingest, moment
  // extraction and the timeline are three APIs that never meet.
  router.post("/:id/to-timeline", validate(Bodies.toTimeline), (req: Request, res: Response, next: NextFunction) => {
    try {
      const asset = store.get(String(req.params.id));
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      if (!asset.info) { res.status(409).json({ error: "media is still ingesting" }); return; }

      const body = (req.body ?? {}) as {
        moments?: Array<{ startSeconds: number; endSeconds: number; title?: string }>;
        startSeconds?: number;
        endSeconds?: number;
      };

      const spans = body.moments?.length
        ? body.moments
        : [{
            startSeconds: body.startSeconds ?? 0,
            endSeconds: body.endSeconds ?? asset.info.durationSeconds,
          }];

      const segments: Segment[] = [];
      for (const span of spans) {
        const inPoint = Math.max(0, span.startSeconds);
        const outPoint = Math.min(asset.info.durationSeconds, span.endSeconds);
        if (outPoint <= inPoint) {
          res.status(400).json({ error: `invalid span ${span.startSeconds}-${span.endSeconds}` });
          return;
        }
        segments.push({
          kind: "source",
          id: randomUUID(),
          srcPath: asset.srcPath,
          inPoint: Number(inPoint.toFixed(3)),
          outPoint: Number(outPoint.toFixed(3)),
          srcDuration: asset.info.durationSeconds,
          audioOffset: 0,
        });
      }

      const timeline: Timeline = { version: 1, segments, effects: [], transitions: [] };
      res.json({
        timeline,
        durationSeconds: Number(
          segments.reduce((sum, sg) => sum + ((sg as any).outPoint - (sg as any).inPoint), 0).toFixed(3)
        ),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/media/:id/reframe — 16:9 -> 9:16 with subject tracking
  router.post("/:id/reframe", validate(Bodies.reframe), (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const asset = store.get(id);
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      if (!asset.info) { res.status(409).json({ error: "media is still ingesting" }); return; }

      const { detector, targetAspect, sampleIntervalSeconds } = (req.body ?? {}) as {
        detector?: "center" | "vision";
        targetAspect?: number;
        sampleIntervalSeconds?: number;
      };

      const outputPath = path.join(MEDIA_DERIVED_DIR, id, "reframed.mp4");
      res.status(202).json({ id, status: "reframing", detector: detector ?? "center" });

      void (async () => {
        try {
          const result = await withSpendScope({ id: mediaSpendId(id) }, () => reframeVideo(asset.srcPath, outputPath, {
            targetAspect,
            sampleIntervalSeconds,
            // Vision costs money per batch, so it is never the default.
            detector: detector === "vision" ? geminiVisionDetector() : centerDetector,
          }));
          logger.info({ id, keyframes: result.keyframes.length }, "Reframe finished");
        } catch (err) {
          logger.error({ id, error: (err as Error).message }, "Reframe failed");
          store.update(id, { error: `reframe failed: ${(err as Error).message}` });
        }
      })();
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/media/:id
  router.delete("/:id", (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const asset = store.get(id);
      if (!asset) { res.status(404).json({ error: "media not found" }); return; }
      try { fs.rmSync(asset.srcPath, { force: true }); } catch { /* already gone */ }
      try { fs.rmSync(path.join(MEDIA_DERIVED_DIR, id), { recursive: true, force: true }); } catch { /* ignore */ }
      store.delete(id);
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/** Zod schema for the upload response, exported for the MCP layer to reuse. */
export const MediaUploadResponseSchema = z.object({
  id: z.string(),
  status: z.string(),
  originalName: z.string(),
});
