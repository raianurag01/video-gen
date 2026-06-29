import path from "path";
import fs from "fs";
import express, { Request, Response } from "express";
import { JobQueueManager } from "../pipeline/queue";
import { PublisherAgent } from "../agents/publisher";

const WEB_DIR = path.resolve(__dirname, "../web");

let queue: JobQueueManager | null = null;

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
