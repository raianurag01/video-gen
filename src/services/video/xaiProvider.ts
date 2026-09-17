import { logger } from "../../core/logger";
import { ESTIMATE } from "../../core/budgetGuard";
import {
  downloadTo, sleep, VideoDownloadError,
  type VideoProvider, type VideoRequest, type VideoResult,
} from "./provider";

const XAI_BASE = () => process.env.XAI_API_BASE ?? "https://api.x.ai/v1";
const MODEL = () => process.env.XAI_VIDEO_MODEL ?? "grok-imagine-video-1.5";

function xaiKey(): string {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new Error("XAI_API_KEY is not set");
  return key;
}

interface StatusResponse {
  status: "pending" | "processing" | "done" | "failed" | "error";
  video?: { url: string; duration?: number };
  progress?: number;
  error?: string;
}

export class XaiVideoProvider implements VideoProvider {
  readonly id = "xai";

  constructor(private readonly opts: { pollMs?: number; maxWaitMs?: number } = {}) {}

  isConfigured(): boolean {
    return !!process.env.XAI_API_KEY;
  }

  estimateUsd(seconds: number): number {
    return ESTIMATE.xaiVideo(seconds);
  }

  async generate(req: VideoRequest): Promise<VideoResult> {
    const model = MODEL();
    const res = await fetch(`${XAI_BASE()}/videos/generations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${xaiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt: req.prompt, aspect_ratio: req.aspectRatio }),
      signal: req.signal,
    });
    if (!res.ok) {
      throw new Error(`xAI video generation failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const submitted = (await res.json()) as { request_id?: string; id?: string };
    const requestId = submitted.request_id || submitted.id;
    if (!requestId) throw new Error(`xAI video generation returned no request_id: ${JSON.stringify(submitted)}`);
    logger.info({ requestId, model }, "xAI video submitted");

    const pollMs = this.opts.pollMs ?? 5000;
    const deadline = Date.now() + (this.opts.maxWaitMs ?? 240_000);
    while (Date.now() < deadline) {
      await sleep(pollMs, req.signal);
      const poll = await fetch(`${XAI_BASE()}/videos/${requestId}`, {
        headers: { Authorization: `Bearer ${xaiKey()}` },
        signal: req.signal,
      });
      if (!poll.ok) {
        // A 404 or a transient error is normal while the job is being set up.
        if (poll.status !== 404) {
          logger.warn({ requestId, status: poll.status }, "xAI video poll warning");
        }
        continue;
      }
      const data = (await poll.json()) as StatusResponse;
      if (data.status === "failed" || data.status === "error") {
        throw new Error(`xAI video generation failed for ${requestId}: ${data.error || "Unknown error"}`);
      }
      if (data.status !== "done" || !data.video?.url) {
        logger.debug({ requestId, status: data.status, progress: data.progress }, "Polling xAI video status");
        continue;
      }

      const seconds = data.video.duration ?? req.durationSeconds;
      const generated = {
        url: data.video.url,
        durationSeconds: req.durationSeconds,
        requestId,
        charge: {
          modelOrAction: model,
          unitsUsed: seconds,
          unitType: "seconds" as const,
          metadata: { requestId },
        },
      };
      try {
        await downloadTo(data.video.url, req.outputPath, req.signal);
      } catch (err) {
        throw new VideoDownloadError((err as Error).message, generated);
      }
      return { ...generated, filePath: req.outputPath };
    }
    throw new Error(`xAI video generation timed out for request ${requestId}`);
  }
}
