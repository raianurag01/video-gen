import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { LocalDB } from "./db";
import { jobLogger, logger } from "../core/logger";
import { killRenderProcess } from "../core/processGuard";
import { hasEnoughDiskSpace } from "./diskManager";
import { CheckpointManager } from "./checkpoint";
import { SpendTracker } from "./spendTracker";
import { generateImage } from "../core/firefly";
import { renderWithAfterEffects, type RenderAssets } from "./render";
import type { CapabilityFlags } from "../core/healthCheck";

interface PipelineInput {
  topic: string;
  voiceSamplePath: string;
  voiceName: string;
  outputDir: string;
  signal?: AbortSignal;
}

interface PipelineProgress {
  step: string;
  message: string;
}

/**
 * Mock pipeline for environments without After Effects / Firefly.
 */
async function runPipelineMock(
  input: PipelineInput,
  onProgress?: (p: PipelineProgress) => void
): Promise<{ render: { outputFile: string } }> {
  const steps = [
    { step: "research", msg: `Researching: ${input.topic}` },
    { step: "analyze", msg: "Classifying content style" },
    { step: "script", msg: "Generating script" },
    { step: "narrate", msg: "Narrating scenes" },
    { step: "voice_clone", msg: `Cloning voice: ${input.voiceSamplePath}` },
    { step: "audio", msg: "Synthesising audio tracks" },
    { step: "render", msg: "Rendering scenes (mock)" },
  ];

  for (const s of steps) {
    if (input.signal?.aborted) throw new Error("Job cancelled by user");
    onProgress?.({ step: s.step, message: s.msg });
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  if (!fs.existsSync(input.outputDir)) {
    fs.mkdirSync(input.outputDir, { recursive: true });
  }
  const outputFile = path.join(input.outputDir, "final.mp4");
  fs.writeFileSync(outputFile, "mock video content", "utf8");

  return { render: { outputFile } };
}

/**
 * Real pipeline using Firefly + After Effects.
 * Supports checkpointing for idempotent retries.
 */
async function runPipelineReal(
  input: PipelineInput,
  flags: CapabilityFlags,
  jobId: string,
  onProgress?: (p: PipelineProgress) => void
): Promise<{ render: { outputFile: string } }> {
  const log = jobLogger(jobId);
  const checkpoint = new CheckpointManager(jobId, input.outputDir);
  const spendTracker = new SpendTracker();

  // Ensure output dir exists
  if (!fs.existsSync(input.outputDir)) {
    fs.mkdirSync(input.outputDir, { recursive: true });
  }

  // ── Early pipeline steps (research, analyze, script, narrate, voice, audio) ──
  const earlySteps = [
    { step: "research", msg: `Researching: ${input.topic}` },
    { step: "analyze", msg: "Classifying content style" },
    { step: "script", msg: "Generating script" },
    { step: "narrate", msg: "Narrating scenes" },
    { step: "voice_clone", msg: `Cloning voice: ${input.voiceSamplePath}` },
    { step: "audio", msg: "Synthesising audio tracks" },
  ];

  for (const s of earlySteps) {
    if (input.signal?.aborted) throw new Error("Job cancelled by user");
    onProgress?.({ step: s.step, message: s.msg });
    // TODO: Replace with real agent calls as they are implemented
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  // ── Firefly Asset Generation ──
  const assetsDir = path.join(input.outputDir, "assets");
  const renderAssets: RenderAssets = {};

  if (flags.fireflyEnabled) {
    onProgress?.({ step: "generate_assets", message: "Generating visual assets with Firefly" });

    if (checkpoint.isStepComplete("firefly_assets")) {
      log.info("Reusing cached Firefly assets from checkpoint");
      const cached = checkpoint.getStepArtifacts("firefly_assets");
      for (const a of cached) {
        if (fs.existsSync(a.path)) {
          renderAssets[a.layer] = a.path;
        }
      }
    } else {
      checkpoint.startStep("firefly_assets");

      // Generate a background image from the topic
      const bgPrompt = `Professional cinematic background for a video about: ${input.topic}. Wide shot, high quality, 4K.`;
      const bgPath = path.join(assetsDir, "bg_image.png");

      if (input.signal?.aborted) throw new Error("Job cancelled by user");

      if (!spendTracker.canSpend(jobId, 1)) {
        throw new Error("Firefly credit cap reached — cannot generate more assets");
      }

      try {
        const result = await generateImage(bgPrompt, bgPath);
        renderAssets["bg_image"] = result.path;
        spendTracker.recordSpend(jobId, result.creditsCost);

        checkpoint.completeStep("firefly_assets", [
          { layer: "bg_image", path: result.path, creditsCost: result.creditsCost },
        ]);
      } catch (err) {
        const msg = (err as Error).message;
        checkpoint.failStep("firefly_assets", msg);
        log.error({ error: msg }, "Firefly asset generation failed — continuing without assets");
        // Non-fatal: render will use template defaults
      }
    }
  } else {
    log.info("Firefly disabled — skipping asset generation");
  }

  // ── After Effects Render ──
  if (flags.renderCapable) {
    onProgress?.({ step: "render", message: "Rendering with After Effects" });

    if (input.signal?.aborted) throw new Error("Job cancelled by user");

    // Add text assets
    renderAssets["title_text"] = input.topic;

    // Add audio if exists (placeholder path — real audio from earlier steps)
    const audioPath = path.join(input.outputDir, "narration.mp3");
    if (fs.existsSync(audioPath)) {
      renderAssets["narration_audio"] = audioPath;
    }

    const result = await renderWithAfterEffects(
      renderAssets,
      input.outputDir,
      jobId,
      input.signal
    );

    return { render: { outputFile: result.outputFile } };
  } else {
    // Fallback to mock render
    onProgress?.({ step: "render", message: "Rendering scenes (mock — AE not available)" });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const outputFile = path.join(input.outputDir, "final.mp4");
    fs.writeFileSync(outputFile, "mock video content", "utf8");
    return { render: { outputFile } };
  }
}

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
  capabilityFlags?: CapabilityFlags;
}

interface CancelToken {
  cancelled: boolean;
  abort: AbortController;
  renderPid?: number;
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

  /** Get IDs of all jobs in terminal states (for disk eviction). */
  getCompletedJobIds(): Set<string> {
    return new Set(
      this.jobs
        .filter((j) => j.status === "completed" || j.status === "failed")
        .map((j) => j.id)
    );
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
      // Kill the render process tree if one is active
      if (token.renderPid) {
        await killRenderProcess(token.renderPid);
      }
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
        if (!job) {
          this.running = false;
          // Recheck to ensure no job was added in the split-second before marking running as false
          const reCheckJob = this.jobs.find((j) => j.status === "pending");
          if (reCheckJob) {
            this.running = true;
            continue;
          }
          break;
        }

        // Pre-flight: check disk space before starting
        if (!hasEnoughDiskSpace(this.opts.outputBase)) {
          this.patch(job, {
            status: "failed",
            progress: "error",
            error: "Insufficient disk space to start job",
          });
          logger.error({ jobId: job.id.slice(0, 8) }, "Job skipped: insufficient disk space");
          continue;
        }

        const token: CancelToken = { cancelled: false, abort: new AbortController() };
        this.cancelTokens.set(job.id, token);
        this.patch(job, { status: "processing", progress: "starting" });

        const log = jobLogger(job.id);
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
          log.info({ step: p.step }, p.message);
        };

        try {
          let result: { render: { outputFile: string } };

          if (this.opts.mock) {
            result = await runPipelineMock(input, onProgress);
          } else {
            const flags = this.opts.capabilityFlags ?? { renderCapable: false, fireflyEnabled: false };
            result = await runPipelineReal(input, flags, job.id, onProgress);
          }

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
            log.error({ error }, "Job failed");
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
