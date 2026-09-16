import path from "path";
import { config } from "dotenv";

// Load .env from project root BEFORE importing modules that construct API
// clients (GoogleGenAI, ElevenLabs) at import time — those clients capture
// process.env.* at import time, so config() must run first.
config({ path: path.resolve(__dirname, "../../.env") });

import fs from "fs";
import express from "express";
import { requireAuth, loginHandler, assertSafeBinding } from "./middleware/auth";
import { errorHandler } from "./middleware/errorHandler";
import { rateLimitWrites } from "./middleware/rateLimit";
import { logger } from "../core/logger";
import { runPreflight } from "../core/healthCheck";
import { registerProcessGuard, onShutdown } from "../core/processGuard";
import { drainRenders } from "../core/renderConcurrency";
import { startEvictionTimer } from "../pipeline/diskManager";

// Database, agent, and queue classes
import { DraftsDB } from "../pipeline/db";
import { ScriptwriterAgent } from "../agents/scriptWriter";
import { AssetMatcherAgent } from "../agents/assetMatcher";
import { StyleDirectorAgent } from "../agents/styleDirector";
import { JobQueueManager } from "../pipeline/queue";

// Modular route factories
import { createDraftsRoutes } from "./routes/drafts";
import { createStyleRoutes } from "./routes/style";
import { createVoiceRoutes } from "./routes/voice";
import { createRenderRoutes } from "./routes/render";
import { createJobsRoutes } from "./routes/jobs";
import { createMemoryRoutes } from "./routes/memory";
import { createAvatarsRoutes } from "./routes/avatars";
import { createFilesRoutes } from "./routes/files";
import { createAnalyticsRoutes } from "./routes/analytics";
import { createTimelineRoutes } from "./routes/timeline";
import { createMediaRoutes } from "./routes/media";
import { createTopicPipelineRoutes } from "./routes/topicPipeline";
import { createChapterPackageRoutes } from "./routes/chapterPackage";

const WEB_DIR = path.resolve(__dirname, "../web");
const PUBLIC_DIR = path.resolve(__dirname, "../../public");
const AVATAR_DIR = path.join(PUBLIC_DIR, "assets/avatars");
const CARTOON_DIR = path.join(PUBLIC_DIR, "assets/cartoons");
const SYNC_OUTPUT_DIR = path.join(PUBLIC_DIR, "output");

// Ensure asset/output directories exist
if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });
if (!fs.existsSync(CARTOON_DIR)) fs.mkdirSync(CARTOON_DIR, { recursive: true });
if (!fs.existsSync(SYNC_OUTPUT_DIR)) fs.mkdirSync(SYNC_OUTPUT_DIR, { recursive: true });

/**
 * Initializes and starts the Express server with modular routers and middleware.
 */
export function startServer(opts: {
  voicePath: string;
  outputBase: string;
  mock: boolean;
  voiceName?: string;
  port?: number;
  host?: string;
}): void {
  // Run preflight checks and register process guard
  registerProcessGuard();
  const capabilityFlags = runPreflight(opts.outputBase);

  // Initialize shared agents/services
  const draftsDb = new DraftsDB();
  const interrupted = draftsDb.failInterruptedWork();
  if (interrupted.renders || interrupted.audio) {
    logger.warn(interrupted, "Marked work interrupted by the last shutdown as failed");
  }
  const scriptwriter = new ScriptwriterAgent();
  const assetMatcher = new AssetMatcherAgent();
  const styleDirector = new StyleDirectorAgent();
  
  const queue = new JobQueueManager({
    voicePath: opts.voicePath,
    outputBase: opts.outputBase,
    mock: opts.mock,
    voiceName: opts.voiceName,
    capabilityFlags,
  });

  const app = express();
  const port = opts.port ?? 3000;
  // Loopback by default: this server spends money on paid APIs.
  const host = opts.host ?? process.env.HOST ?? "127.0.0.1";
  assertSafeBinding(host, process.env.API_SECRET);

  // Uploads go through multer, not here; JSON bodies are text and settings.
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT ?? "2mb" }));

  // Serve the dashboard front-end files (HTML, CSS, JS)
  app.use(express.static(WEB_DIR));

  // Everything that reads data or spends money sits behind auth, including
  // rendered output.
  app.get("/login", loginHandler);
  app.use("/api", requireAuth, rateLimitWrites());
  app.use("/files", requireAuth);
  app.use("/output", requireAuth, express.static(opts.outputBase));

  // Expose avatars / assets
  app.use("/public", express.static(PUBLIC_DIR));

  // Mount modular routes
  app.use("/api", createDraftsRoutes({ draftsDb, scriptwriter, outputBase: opts.outputBase }));
  app.use("/api", createStyleRoutes({ draftsDb, styleDirector, outputBase: opts.outputBase }));
  app.use("/api", createVoiceRoutes({ draftsDb, outputBase: opts.outputBase, voicePath: opts.voicePath, mock: opts.mock, voiceName: opts.voiceName }));
  app.use("/api", createRenderRoutes({ draftsDb, styleDirector, scriptwriter, assetMatcher, outputBase: opts.outputBase, mock: opts.mock }));
  app.use("/api", createJobsRoutes({ queue }));
  app.use("/api/memory", createMemoryRoutes());
  app.use("/api/avatars", createAvatarsRoutes({ draftsDb }));
  app.use("/api/analytics", createAnalyticsRoutes());
  app.use("/api/timeline", createTimelineRoutes({ draftsDb, outputBase: opts.outputBase }));
  app.use("/api/media", createMediaRoutes());
  app.use("/api", createTopicPipelineRoutes({ outputBase: opts.outputBase }));
  app.use("/api", createChapterPackageRoutes({ draftsDb, outputBase: opts.outputBase }));
  app.use("/files", createFilesRoutes({ outputBase: opts.outputBase }));

  // Centralized Express error handler (must be mounted after all routes)
  app.use(errorHandler);

  // Start disk eviction timer (runs every 6 hours). An output directory is "active" —
  // exempt from age-based eviction — if it belongs to a legacy queue job still pending/
  // processing, or a draft still generating voice or rendering. Everything else (the
  // draft-wizard's real output/<draftId>/ folders, which are the actual growth driver)
  // is swept once past OUTPUT_RETENTION_DAYS, not just legacy queue jobs.
  const isOutputActive = (id: string): boolean => {
    const job = queue.getJob(id);
    if (job && (job.status === "pending" || job.status === "processing")) return true;
    const draft = draftsDb.getDraft(id);
    if (draft && (draft.renderStatus === "rendering" || draft.audioStatus === "generating")) return true;
    return false;
  };
  startEvictionTimer(opts.outputBase, isOutputActive);

  const server = app.listen(port, host, () => {
    logger.info({ port, renderCapable: capabilityFlags.renderCapable, fireflyEnabled: capabilityFlags.fireflyEnabled },
      "Video Gen server ready");
    logger.info({ host }, "Listening");
    logger.info(`  Dashboard → http://localhost:${port}/dashboard.html`);
    logger.info(`  API       → http://localhost:${port}/api/jobs`);
  });

  onShutdown(async () => {
    server.close();
    const graceMs = parseInt(process.env.SHUTDOWN_GRACE_MS ?? "30000", 10);
    const finished = await drainRenders(graceMs);
    if (!finished) logger.warn({ graceMs }, "Renders still running at shutdown; they will be marked failed on next start");
  });
}

// Support running the server directly (e.g. via `ts-node src/server/index.ts`)
if (require.main === module) {
  const args = process.argv.slice(2);
  const mock = args.includes("--mock");
  const getArg = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
  };

  startServer({
    voicePath: path.resolve(getArg("--voice") ?? "./samples/my-voice.mp3"),
    outputBase: path.resolve(getArg("--output") ?? "./output"),
    mock,
    voiceName: getArg("--voice-name") ?? "my-voice",
    port: getArg("--port") ? parseInt(getArg("--port")!, 10) : undefined,
  });
}
