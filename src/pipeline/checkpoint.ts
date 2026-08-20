import fs from "fs";
import path from "path";
import { logger } from "../core/logger";

export interface StepArtifact {
  layer: string;
  path: string;
  creditsCost?: number;
}

export interface StepStatus {
  status: "pending" | "complete" | "failed";
  completedAt?: string;
  artifacts?: StepArtifact[];
  error?: string;
}

export interface JobManifest {
  jobId: string;
  steps: Record<string, StepStatus>;
}

/**
 * Manages per-job checkpoint manifests for idempotent retries.
 * Persists step completion to disk so requeued jobs skip finished steps.
 */
export class CheckpointManager {
  private manifestPath: string;
  private manifest: JobManifest;

  constructor(jobId: string, outputDir: string) {
    this.manifestPath = path.join(outputDir, "manifest.json");

    if (fs.existsSync(this.manifestPath)) {
      try {
        this.manifest = JSON.parse(fs.readFileSync(this.manifestPath, "utf8"));
        logger.info({ jobId: jobId.slice(0, 8) }, "Loaded existing checkpoint manifest");
      } catch {
        logger.warn({ jobId: jobId.slice(0, 8) }, "Corrupt manifest — starting fresh");
        this.manifest = { jobId, steps: {} };
      }
    } else {
      this.manifest = { jobId, steps: {} };
    }
  }

  /** Check if a step is already completed. */
  isStepComplete(stepName: string): boolean {
    return this.manifest.steps[stepName]?.status === "complete";
  }

  /** Get artifacts from a completed step (for reuse on requeue). */
  getStepArtifacts(stepName: string): StepArtifact[] {
    return this.manifest.steps[stepName]?.artifacts ?? [];
  }

  /** Mark a step as complete with its produced artifacts. */
  completeStep(stepName: string, artifacts: StepArtifact[] = []): void {
    this.manifest.steps[stepName] = {
      status: "complete",
      completedAt: new Date().toISOString(),
      artifacts,
    };
    this.save();
  }

  /** Mark a step as failed. */
  failStep(stepName: string, error: string): void {
    this.manifest.steps[stepName] = {
      status: "failed",
      error,
    };
    this.save();
  }

  /** Mark a step as pending (in progress). */
  startStep(stepName: string): void {
    this.manifest.steps[stepName] = { status: "pending" };
    this.save();
  }

  private save(): void {
    const dir = path.dirname(this.manifestPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.manifestPath, JSON.stringify(this.manifest, null, 2), "utf8");
  }
}
