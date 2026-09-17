import { Router, Request, Response } from "express";
import { randomUUID } from "crypto";
import path from "path";
import fs from "fs";
import { TopicPipeline, type PipelineProgress, type PipelineResult } from "../../pipeline/topicPipeline";
import { logger } from "../../core/logger";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";
import { getVideoProvider, VIDEO_PROVIDER_IDS } from "../../services/video/clipGenerator";

// ── In-memory job store ───────────────────────────────────────────────────────
// Jobs are short-lived (pipeline runs in a few minutes). No DB needed.

type JobStatus = "pending" | "running" | "done" | "error";

interface Job {
  id: string;
  topic: string;
  status: JobStatus;
  progress: PipelineProgress[];
  result?: PipelineResult;
  error?: string;
  /** SSE subscribers waiting for progress events */
  subscribers: Response[];
}

const jobs = new Map<string, Job>();

function broadcastProgress(job: Job, progress: PipelineProgress) {
  job.progress.push(progress);
  const payload = JSON.stringify(progress);
  for (const sub of job.subscribers) {
    try {
      sub.write(`data: ${payload}\n\n`);
    } catch {
      // subscriber disconnected
    }
  }
}

function broadcastDone(job: Job) {
  const payload = JSON.stringify({ event: "done", result: job.result });
  for (const sub of job.subscribers) {
    try {
      sub.write(`data: ${payload}\n\n`);
      sub.end();
    } catch {
      // subscriber disconnected
    }
  }
  job.subscribers = [];
}

function broadcastError(job: Job, message: string) {
  const payload = JSON.stringify({ event: "error", message });
  for (const sub of job.subscribers) {
    try {
      sub.write(`data: ${payload}\n\n`);
      sub.end();
    } catch {
      // subscriber disconnected
    }
  }
  job.subscribers = [];
}

// ── Route factory ─────────────────────────────────────────────────────────────

export function createTopicPipelineRoutes(opts: { outputBase: string }) {
  const router = Router();
  const pipeline = new TopicPipeline(opts.outputBase);

  /** GET /api/topic-pipeline/providers — which video backends have a key, and the default. */
  router.get("/topic-pipeline/providers", (_req: Request, res: Response) => {
    const configured = VIDEO_PROVIDER_IDS.filter((id) => {
      try { getVideoProvider(id); return true; } catch { return false; }
    });
    res.json({ providers: configured, default: (process.env.VIDEO_PROVIDER ?? "xai").toLowerCase() });
  });

  /**
   * POST /api/topic-pipeline
   * Body: { topic: string, manualResearch?: [{ source: string, text: string }] }
   * Returns: { jobId: string }
   */
  router.post("/topic-pipeline", validate(Bodies.topicPipeline), (req: Request, res: Response) => {
    const { topic, manualResearch, videoProvider } = req.body as {
      topic?: string;
      manualResearch?: Array<{ source: string; text: string }>;
      videoProvider?: string;
    };

    if (!topic || typeof topic !== "string" || topic.trim().length < 3) {
      res.status(400).json({ error: "topic must be at least 3 characters" });
      return;
    }

    try {
      getVideoProvider(videoProvider);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    const jobId = randomUUID();
    const job: Job = {
      id: jobId,
      topic: topic.trim(),
      status: "pending",
      progress: [],
      subscribers: [],
    };
    jobs.set(jobId, job);

    logger.info({ jobId, topic: job.topic }, "TopicPipeline job created");

    // Start pipeline asynchronously
    job.status = "running";
    pipeline
      .run({ topic: job.topic, manualResearch, videoProvider }, (progress) => {
        broadcastProgress(job, progress);
      })
      .then((result) => {
        job.status = "done";
        job.result = result;
        broadcastDone(job);
        logger.info({ jobId }, "TopicPipeline job done");
      })
      .catch((err: Error) => {
        job.status = "error";
        job.error = err.message;
        broadcastError(job, err.message);
        logger.error({ jobId, err: err.message }, "TopicPipeline job failed");
      });

    res.json({ jobId });
  });

  /**
   * GET /api/topic-pipeline/:jobId/stream
   * Server-Sent Events stream of PipelineProgress events.
   */
  router.get("/topic-pipeline/:jobId/stream", (req: Request, res: Response) => {
    const job = jobs.get(req.params["jobId"] as string);
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }

    // SSE headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    // Replay past progress so late subscribers get full history
    for (const p of job.progress) {
      res.write(`data: ${JSON.stringify(p)}\n\n`);
    }

    if (job.status === "done") {
      res.write(`data: ${JSON.stringify({ event: "done", result: job.result })}\n\n`);
      res.end();
      return;
    }

    if (job.status === "error") {
      res.write(`data: ${JSON.stringify({ event: "error", message: job.error })}\n\n`);
      res.end();
      return;
    }

    job.subscribers.push(res);

    req.on("close", () => {
      job.subscribers = job.subscribers.filter((s) => s !== res);
    });
  });

  /**
   * GET /api/topic-pipeline/:jobId/result
   * Returns the final PipelineResult once the job is done.
   */
  router.get("/topic-pipeline/:jobId/result", (req: Request, res: Response) => {
    const job = jobs.get(req.params["jobId"] as string);
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }
    if (job.status !== "done") {
      res.status(202).json({ status: job.status, error: job.error });
      return;
    }
    res.json({ status: "done", result: job.result });
  });

  /**
   * GET /api/topic-pipeline/:jobId/audio
   * Streams the generated narration MP3 directly.
   */
  router.get("/topic-pipeline/:jobId/audio", (req: Request, res: Response) => {
    const job = jobs.get(req.params["jobId"] as string);
    if (!job || job.status !== "done" || !job.result) {
      res.status(404).json({ error: "Audio not ready" });
      return;
    }

    const audioPath = job.result.audioPath;
    if (!fs.existsSync(audioPath)) {
      res.status(404).json({ error: "Audio file not found on disk" });
      return;
    }

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Disposition", `inline; filename="narration.mp3"`);
    fs.createReadStream(audioPath).pipe(res);
  });

  /**
   * GET /api/topic-pipeline/:jobId/video
   * Streams the final stitched video MP4 directly.
   */
  router.get("/topic-pipeline/:jobId/video", (req: Request, res: Response) => {
    const job = jobs.get(req.params["jobId"] as string);
    if (!job || job.status !== "done" || !job.result) {
      res.status(404).json({ error: "Video not ready" });
      return;
    }

    const videoPath = job.result.finalVideoPath;
    if (!videoPath || !fs.existsSync(videoPath)) {
      res.status(404).json({ error: "Video file not found on disk" });
      return;
    }

    const stat = fs.statSync(videoPath);
    const range = req.headers.range;

    if (range) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      const chunksize = end - start + 1;
      const file = fs.createReadStream(videoPath, { start, end });
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": chunksize,
        "Content-Type": "video/mp4",
      });
      file.pipe(res);
    } else {
      res.writeHead(200, {
        "Content-Length": stat.size,
        "Content-Type": "video/mp4",
        "Content-Disposition": `inline; filename="final_video.mp4"`,
      });
      fs.createReadStream(videoPath).pipe(res);
    }
  });

  /**
   * GET /api/topic-pipeline/:jobId/html
   * Redirects to the static video_prompts.html file via the /output route.
   */
  router.get("/topic-pipeline/:jobId/html", (req: Request, res: Response) => {
    const job = jobs.get(req.params["jobId"] as string);
    if (!job || job.status !== "done" || !job.result) {
      res.status(404).json({ error: "HTML not ready" });
      return;
    }

    // Build a relative URL using the slug
    const slug = job.result.slug;
    res.redirect(`/output/${slug}/video_prompts.html`);
  });

  return router;
}
