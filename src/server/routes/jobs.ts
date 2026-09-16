import { Router, Request, Response, NextFunction } from "express";
import { JobQueueManager } from "../../pipeline/queue";
import { PublisherAgent } from "../../agents/publisher";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";

interface RouteDependencies {
  queue: JobQueueManager | null;
}

export function createJobsRoutes(deps: RouteDependencies): Router {
  const router = Router();
  const publisher = new PublisherAgent();

  // POST /api/jobs
  router.post("/", validate(Bodies.createJob), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { topic } = req.body as { topic?: string };
      if (!topic) {
        res.status(400).json({ error: "topic is required" });
        return;
      }
      if (!deps.queue) {
        res.status(503).json({ error: "Job queue is not initialized" });
        return;
      }
      const id = deps.queue.addJob(topic);
      res.status(201).json({ id });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/jobs
  router.get("/", (_req: Request, res: Response, next: NextFunction) => {
    try {
      if (!deps.queue) {
        res.status(503).json({ error: "Job queue is not initialized" });
        return;
      }
      res.json(deps.queue.allJobs());
    } catch (err) {
      next(err);
    }
  });

  // GET /api/jobs/:id
  router.get("/:id", (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!deps.queue) {
        res.status(503).json({ error: "Job queue is not initialized" });
        return;
      }
      const job = deps.queue.getJob(id);
      if (!job) {
        res.status(404).json({ error: "job not found" });
        return;
      }
      res.json(job);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/jobs/:id
  router.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!deps.queue) {
        res.status(503).json({ error: "Job queue is not initialized" });
        return;
      }
      const cancelled = await deps.queue.cancelJob(id);
      if (!cancelled) {
        res.status(400).json({ error: "Job cannot be cancelled (already completed, failed, or not found)" });
        return;
      }
      res.json({ status: "cancelled", id });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/:id/publish
  router.post("/:id/publish", validate(Bodies.publishJob), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const platform = String((req.body as { platform?: string }).platform ?? "youtube") as
        "youtube" | "instagram" | "x";

      if (!deps.queue) {
        res.status(503).json({ error: "Job queue is not initialized" });
        return;
      }
      const job = deps.queue.getJob(id);
      if (!job) {
        res.status(404).json({ error: "job not found" });
        return;
      }
      if (job.status !== "completed") {
        res.status(409).json({ error: `job is '${job.status}', must be 'completed' to publish` });
        return;
      }

      deps.queue.updateJob(id, { status: "publishing", progress: `publishing to ${platform}` });

      // This legacy queue job has no script attached (its research/script/narrate steps are still
      // scaffolding — see pipeline/queue.ts), so metadata here is topic-only, not content-aware.
      // For real script-grounded metadata use POST /api/jobs/publish-draft against a draft instead.
      const metadata = await publisher.generateMetadata(job.topic, null, platform);

      // No platform upload integration exists anywhere in this codebase (no YouTube/Instagram/X
      // API client) — this does not publish anything. Explicitly marked mock rather than disguised
      // behind a "network upload" delay, so nothing downstream mistakes this for real distribution.
      setTimeout(() => {
        deps.queue?.updateJob(id, {
          status: "published",
          progress: `mock-published to ${platform} — no real platform upload occurred`,
          publishedMetadata: { platform, mock: true, ...metadata },
        });
      }, 2000);

      res.json({ status: "publishing", platform, mock: true, metadata });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
