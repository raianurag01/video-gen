import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { runMockPipeline } from "./mock";
import { runPipeline, PipelineInput, PipelineProgress } from "./index";
import { LocalDB } from "./db";

export type VideoJob = {
  id: string;
  topic: string;
  status: "pending" | "processing" | "completed" | "failed" | "publishing" | "published";
  progress: string;
  error?: string;
  outputPath?: string;
  publishedMetadata?: Record<string, unknown>;
};

export interface QueueJobOptions {
  voicePath: string;
  outputBase: string;
  mock: boolean;
  voiceName?: string;
}

interface CancelToken {
  cancelled: boolean;
  abort: AbortController;
}

export class JobQueueManager {
  private jobs: VideoJob[];
  private running = false;
  private opts: QueueJobOptions;
  private db: LocalDB;
  private writeQueue: Promise<void> = Promise.resolve();
  // keyed by jobId; present only while job is processing
  private cancelTokens = new Map<string, CancelToken>();

  constructor(opts: QueueJobOptions) {
    this.opts = opts;
    this.db   = new LocalDB();
    this.jobs = this.db.read().map((j) =>
      j.status === "processing" ? { ...j, status: "pending", progress: "requeued" } : j
    );
  }

  addJob(topic: string): string {
    const id = randomUUID();
    const job: VideoJob = { id, topic, status: "pending", progress: "queued" };
    this.jobs.push(job);
    this.persist();
    this.processQueue().catch(() => {});
    return id;
  }

  getJob(id: string): VideoJob | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  updateJob(id: string, update: Partial<VideoJob>): VideoJob | undefined {
    const job = this.getJob(id);
    if (!job) return undefined;
    this.patch(job, update);
    return job;
  }

  allJobs(): VideoJob[] {
    return this.jobs;
  }

  async cancelJob(id: string): Promise<boolean> {
    const job = this.getJob(id);
    if (!job) return false;

    if (job.status === "completed" || job.status === "failed" ||
        job.status === "publishing" || job.status === "published") {
      return false;
    }

    if (job.status === "pending") {
      this.patch(job, { status: "failed", progress: "cancelled", error: "Job cancelled by user" });
      return true;
    }

    // status === "processing"
    const token = this.cancelTokens.get(id);
    if (token) {
      token.cancelled = true;
      token.abort.abort();
    }

    this.patch(job, { status: "failed", progress: "cancelled", error: "Job cancelled by user" });

    // Clean up any partially written output directory
    const outputDir = path.resolve(this.opts.outputBase, id);
    try {
      if (fs.existsSync(outputDir)) fs.rmSync(outputDir, { recursive: true, force: true });
    } catch { /* non-fatal */ }

    this.cancelTokens.delete(id);
    return true;
  }

  private persist(): void {
    this.writeQueue = this.writeQueue.then(() => {
      this.db.write(this.jobs);
    }).catch(() => {});
  }

  private patch(job: VideoJob, update: Partial<VideoJob>): void {
    Object.assign(job, update);
    this.persist();
  }

  private async processQueue(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      while (true) {
        const job = this.jobs.find((j) => j.status === "pending");
        if (!job) break;

        const token: CancelToken = { cancelled: false, abort: new AbortController() };
        this.cancelTokens.set(job.id, token);
        this.patch(job, { status: "processing", progress: "starting" });

        const outputDir = path.resolve(this.opts.outputBase, job.id);
        const input: PipelineInput = {
          topic:           job.topic,
          voiceSamplePath: path.resolve(this.opts.voicePath),
          voiceName:       this.opts.voiceName ?? "my-voice",
          outputDir,
          signal:          token.abort.signal,
        };

        const onProgress = (p: PipelineProgress) => {
          // Drop progress updates if the job was already cancelled
          if (token.cancelled) return;
          const msg = `[${p.step}] ${p.message}`;
          this.patch(job, { progress: msg });
          const ts = new Date().toISOString().slice(11, 19);
          console.log(`[${ts}] [job:${job.id.slice(0, 8)}] ${msg}`);
        };

        try {
          const result = this.opts.mock
            ? await runMockPipeline(input, onProgress)
            : await runPipeline(input, onProgress);

          if (!token.cancelled) {
            this.patch(job, {
              status:     "completed",
              progress:   "done",
              outputPath: result.render.outputFile,
            });
          }
        } catch (e) {
          if (!token.cancelled) {
            const error = (e as Error).message;
            this.patch(job, { status: "failed", progress: "error", error });
            console.error(`[job:${job.id.slice(0, 8)}] failed: ${error}`);
          }
        } finally {
          this.cancelTokens.delete(job.id);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
