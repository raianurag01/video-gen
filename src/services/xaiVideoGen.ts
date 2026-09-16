import fs from "fs";
import path from "path";
import { logger } from "../core/logger";
import { checkSpend, ESTIMATE } from "../core/budgetGuard";
import { financialLedger } from "../core/financialLedger";
import type { ScriptScene } from "../agents/videoScriptWriter";
import type { AudioSegment } from "../pipeline/audioProducer";

const XAI_BASE = process.env.XAI_API_BASE ?? "https://api.x.ai/v1";

function xaiKey(): string {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new Error("XAI_API_KEY is not set");
  return key;
}

export interface GeneratedVideoClip {
  sceneId: number;
  filePath: string;
  url: string;
  durationSeconds: number;
}

interface XaiVideoGenResponse {
  request_id?: string;
  id?: string;
  error?: string;
}

interface XaiVideoStatusResponse {
  status: "pending" | "processing" | "done" | "failed" | "error";
  video?: {
    url: string;
    duration?: number;
  };
  progress?: number;
  error?: string;
}

/**
 * Initiates video generation for a single prompt via xAI Video API.
 */
const videoModel = () => process.env.XAI_VIDEO_MODEL ?? "grok-imagine-video-1.5";

async function submitVideoGeneration(prompt: string): Promise<string> {
  const model = videoModel();
  const res = await fetch(`${XAI_BASE}/videos/generations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${xaiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      prompt,
      aspect_ratio: "9:16",
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`xAI video generation failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = (await res.json()) as XaiVideoGenResponse;
  const reqId = data.request_id || data.id;
  if (!reqId) {
    throw new Error(`xAI video generation returned no request_id: ${JSON.stringify(data)}`);
  }
  return reqId;
}

/**
 * Polls xAI video status until completion or timeout.
 */
async function pollVideoUntilDone(
  requestId: string,
  maxWaitMs = 240000,
  pollIntervalMs = 5000
): Promise<{ url: string; duration?: number }> {
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));

    const res = await fetch(`${XAI_BASE}/videos/${requestId}`, {
      headers: { Authorization: `Bearer ${xaiKey()}` },
    });

    if (!res.ok) {
      // 404 or transient error during initial processing can happen
      if (res.status === 404) continue;
      const errText = await res.text();
      logger.warn({ requestId, status: res.status, err: errText }, "xAI video poll warning");
      continue;
    }

    const data = (await res.json()) as XaiVideoStatusResponse;

    if (data.status === "done" && data.video?.url) {
      return { url: data.video.url, duration: data.video.duration };
    }

    if (data.status === "failed" || data.status === "error") {
      throw new Error(`xAI video generation failed for ${requestId}: ${data.error || "Unknown error"}`);
    }

    logger.debug({ requestId, status: data.status, progress: data.progress }, "Polling xAI video status");
  }

  throw new Error(`xAI video generation timed out for request ${requestId}`);
}

/**
 * Downloads a video file from a URL and saves it to local disk.
 */
async function downloadVideo(url: string, outputPath: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download video from ${url} (${res.status})`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPath, Buffer.from(arrayBuffer));
}

export class XaiVideoGenerator {
  /**
   * Generates video clips for each scene in parallel/batches.
   *
   * @param scenes Script scenes with video prompts
   * @param audioSegments Corresponding audio segments for durations
   * @param outputDir Target directory to save scene_1.mp4, etc.
   * @param onProgress Callback receiving progress (completedClips, totalClips)
   */
  async generateClips(
    scenes: ScriptScene[],
    audioSegments: AudioSegment[],
    outputDir: string,
    onProgress?: (completed: number, total: number, sceneId: number) => void
  ): Promise<GeneratedVideoClip[]> {
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    logger.info({ scenes: scenes.length }, "XaiVideoGenerator: starting clip generation");

    // Clips run three at a time, so three per-clip checks can all pass before
    // any of them is recorded. Check the whole set once before starting.
    const plannedSeconds = scenes.reduce(
      (n, scene) => n + (audioSegments.find((s) => s.sceneId === scene.sceneId)?.durationSeconds ?? 10), 0);
    checkSpend("xai.video.batch", undefined, ESTIMATE.xaiVideo(plannedSeconds));

    let completed = 0;
    const total = scenes.length;

    // Process scenes with concurrency limit (e.g., 3 at a time) to avoid overwhelming API
    const CONCURRENCY = 3;
    const results: GeneratedVideoClip[] = new Array(total);

    const generateSingle = async (scene: ScriptScene, index: number) => {
      const seg = audioSegments.find((s) => s.sceneId === scene.sceneId);
      const targetDuration = seg?.durationSeconds ?? 10;
      const outputPath = path.join(outputDir, `scene_${scene.sceneId}.mp4`);

      logger.info({ sceneId: scene.sceneId, prompt: scene.videoPrompt.slice(0, 60) }, "Submitting video prompt to xAI");

      checkSpend("xai.video", undefined, ESTIMATE.xaiVideo(targetDuration));
      const requestId = await submitVideoGeneration(scene.videoPrompt);
      logger.info({ sceneId: scene.sceneId, requestId }, "xAI video request submitted, polling status");

      const { url: videoUrl, duration } = await pollVideoUntilDone(requestId);
      // Billed once generated, whether or not the download below succeeds.
      financialLedger.record({
        agentName: "videoRenderer",
        provider: "xai",
        action: "topic_video_clip",
        modelOrAction: videoModel(),
        unitsUsed: duration ?? targetDuration,
        unitType: "seconds",
        metadata: { sceneId: scene.sceneId, requestId },
      });
      logger.info({ sceneId: scene.sceneId, videoUrl }, "xAI video ready, downloading to disk");

      await downloadVideo(videoUrl, outputPath);

      completed++;
      onProgress?.(completed, total, scene.sceneId);

      results[index] = {
        sceneId: scene.sceneId,
        filePath: outputPath,
        url: videoUrl,
        durationSeconds: targetDuration,
      };
    };

    // Run in chunks
    for (let i = 0; i < scenes.length; i += CONCURRENCY) {
      const batch = scenes.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map((scene, batchIdx) => generateSingle(scene, i + batchIdx)));
    }

    logger.info({ totalClips: results.length }, "XaiVideoGenerator: all clips generated and downloaded");
    return results;
  }
}
