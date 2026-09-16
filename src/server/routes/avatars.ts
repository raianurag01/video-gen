import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { DraftsDB } from "../../pipeline/db";
import { getStyleSpec } from "../../pipeline/styleSpec";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";
import { logger } from "../../core/logger";

interface RouteDependencies {
  draftsDb: DraftsDB;
}

const PUBLIC_DIR = path.resolve(__dirname, "../../../public");
const AVATAR_DIR = path.join(PUBLIC_DIR, "assets/avatars");
const CARTOON_DIR = path.resolve(__dirname, "../../../src/web/assets/avatars");
const SYNC_OUTPUT_DIR = path.join(PUBLIC_DIR, "output");
const SYNC_API_BASE = "https://api.sync.so/v2";
const HEYGEN_API_BASE = "https://api.heygen.com";

if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });
if (!fs.existsSync(SYNC_OUTPUT_DIR)) fs.mkdirSync(SYNC_OUTPUT_DIR, { recursive: true });

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function heygenFetch(pathname: string, init: RequestInit = {}) {
  const apiKey = process.env.HEYGEN_API_KEY ?? "";
  return fetch(`${HEYGEN_API_BASE}${pathname}`, {
    ...init,
    headers: { "X-Api-Key": apiKey, ...(init.headers ?? {}) },
  });
}

export function createAvatarsRoutes(deps: RouteDependencies): Router {
  const router = Router();

  // GET /api/avatars/heygen/catalog
  router.get("/heygen/catalog", async (_req: Request, res: Response, next: NextFunction) => {
    try {
      if (!process.env.HEYGEN_API_KEY) {
        res.status(400).json({ error: "HEYGEN_API_KEY is not set" });
        return;
      }
      const [avatarsRes, voicesRes] = await Promise.all([
        heygenFetch("/v2/avatars"),
        heygenFetch("/v2/voices"),
      ]);
      const avatarsJson = (await avatarsRes.json()) as { data?: { avatars?: any[] } };
      const voicesJson  = (await voicesRes.json()) as { data?: { voices?: any[] } };

      const avatars = (avatarsJson.data?.avatars ?? []).slice(0, 100).map((a: any) => ({
        avatar_id: a.avatar_id,
        name: a.avatar_name ?? a.name ?? a.avatar_id,
        preview: a.preview_image_url ?? a.preview_url ?? null,
      }));
      const voices = (voicesJson.data?.voices ?? []).slice(0, 200).map((v: any) => ({
        voice_id: v.voice_id,
        name: v.name ?? v.voice_id,
        language: v.language ?? null,
        gender: v.gender ?? null,
      }));
      res.json({ avatars, voices });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/avatars/upload
  router.post(
    "/upload",
    avatarUpload.single("file"),
    (req: Request, res: Response, next: NextFunction) => {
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
        next(err);
      }
    }
  );

  // GET /api/avatars/local-cartoons
  router.get("/local-cartoons", async (_req: Request, res: Response, next: NextFunction) => {
    try {
      if (!fs.existsSync(CARTOON_DIR)) {
        res.json({ files: [] });
        return;
      }
      const entries = await fs.promises.readdir(CARTOON_DIR);
      const files = entries.filter((f) => [".png", ".jpg", ".jpeg", ".webp"].includes(path.extname(f).toLowerCase()));
      res.json({ files });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/avatars/map-local
  router.post("/map-local", validate(Bodies.mapLocal), async (req: Request, res: Response, next: NextFunction) => {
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
      next(err);
    }
  });

  // POST /api/avatars/animate-real
  router.post("/animate-real", validate(Bodies.animateReal), async (req: Request, res: Response, next: NextFunction) => {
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

      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      if (!getStyleSpec(draft.visualConfig.styleType).supportsLipSync) {
        res.status(409).json({ error: `${getStyleSpec(draft.visualConfig.styleType).label} doesn't use lip-sync animation — this only applies to Stock Footage's on-screen host.` });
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
      form.append("image", new Blob([fs.readFileSync(avatarPath)], { type: "image/png" }), `host_${hostLabel}.png`);
      form.append("audio", new Blob([fs.readFileSync(draft.audioPath)], { type: "audio/mpeg" }), "voiceover.mp3");

      let created: { id?: string };
      try {
        const createRes = await fetch(`${SYNC_API_BASE}/generate`, {
          method: "POST",
          headers: authHeader,
          body: form,
        });
        if (!createRes.ok) {
          logger.error({ status: createRes.status, body: (await createRes.text()).slice(0, 500) }, "Sync.so create failed");
          res.status(502).json({ error: "Sync Labs failed" });
          return;
        }
        created = await createRes.json();
      } catch (gatewayErr) {
        logger.error({ err: gatewayErr }, "Sync.so request failed");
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
      next(err);
    }
  });

  return router;
}
