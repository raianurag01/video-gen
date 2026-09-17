import fs from "fs";
import path from "path";
import { logger } from "../../core/logger";
import { checkSpend } from "../../core/budgetGuard";
import { financialLedger } from "../../core/financialLedger";
import type { ScriptScene } from "../../agents/videoScriptWriter";
import type { AudioSegment } from "../../pipeline/audioProducer";
import { VideoDownloadError, type VideoAspectRatio, type VideoProvider, type VideoRequest, type VideoResult } from "./provider";
import { XaiVideoProvider } from "./xaiProvider";
import { PixverseProvider } from "./pixverseProvider";

const PROVIDERS: Record<string, () => VideoProvider> = {
  xai: () => new XaiVideoProvider(),
  pixverse: () => new PixverseProvider(),
};

export const VIDEO_PROVIDER_IDS = Object.keys(PROVIDERS);

/** The provider named by `id`, else VIDEO_PROVIDER, else xAI. */
export function getVideoProvider(id?: string): VideoProvider {
  const name = (id ?? process.env.VIDEO_PROVIDER ?? "xai").toLowerCase();
  const make = PROVIDERS[name];
  if (!make) throw new Error(`Unknown video provider "${name}". Use one of: ${VIDEO_PROVIDER_IDS.join(", ")}`);
  const provider = make();
  if (!provider.isConfigured()) throw new Error(`Video provider "${name}" has no API key configured`);
  return provider;
}

/**
 * The only way a clip gets made: checked against the spend cap first, and
 * recorded once the provider reports it generated, even if the download then
 * fails (it was billed either way).
 */
export async function generateVideoClip(provider: VideoProvider, req: VideoRequest): Promise<VideoResult> {
  checkSpend(`video.${provider.id}`, undefined, provider.estimateUsd(req.durationSeconds));
  const record = (r: Pick<VideoResult, "charge">) => financialLedger.record({
    agentName: "videoRenderer",
    provider: provider.id,
    action: "video_clip",
    ...r.charge,
  });
  try {
    const result = await provider.generate(req);
    record(result);
    return result;
  } catch (err) {
    if (err instanceof VideoDownloadError) record(err.generated);
    throw err;
  }
}

export interface GeneratedVideoClip {
  sceneId: number;
  filePath: string;
  url: string;
  durationSeconds: number;
}

/** Makes one clip per scene, a few at a time, with any provider. */
export class VideoClipGenerator {
  constructor(
    readonly provider: VideoProvider = getVideoProvider(),
    private readonly opts: { aspectRatio?: VideoAspectRatio; concurrency?: number } = {}
  ) {}

  async generateClips(
    scenes: ScriptScene[],
    audioSegments: AudioSegment[],
    outputDir: string,
    onProgress?: (completed: number, total: number, sceneId: number) => void
  ): Promise<GeneratedVideoClip[]> {
    fs.mkdirSync(outputDir, { recursive: true });
    const secondsFor = (scene: ScriptScene) =>
      audioSegments.find((s) => s.sceneId === scene.sceneId)?.durationSeconds ?? 10;

    // Clips run a few at a time, so their per-clip checks can all pass before
    // any is recorded. Check the whole set once before starting.
    const plannedUsd = scenes.reduce((n, s) => n + this.provider.estimateUsd(secondsFor(s)), 0);
    checkSpend(`video.${this.provider.id}.batch`, undefined, plannedUsd);
    logger.info({ provider: this.provider.id, scenes: scenes.length, plannedUsd }, "Starting clip generation");

    const concurrency = this.opts.concurrency ?? 3;
    const results: GeneratedVideoClip[] = new Array(scenes.length);
    let completed = 0;

    for (let i = 0; i < scenes.length; i += concurrency) {
      await Promise.all(scenes.slice(i, i + concurrency).map(async (scene, k) => {
        const target = secondsFor(scene);
        const outputPath = path.join(outputDir, `scene_${scene.sceneId}.mp4`);
        const r = await generateVideoClip(this.provider, {
          prompt: scene.videoPrompt,
          aspectRatio: this.opts.aspectRatio ?? "9:16",
          durationSeconds: target,
          outputPath,
        });
        results[i + k] = { sceneId: scene.sceneId, filePath: r.filePath, url: r.url, durationSeconds: target };
        onProgress?.(++completed, scenes.length, scene.sceneId);
      }));
    }

    logger.info({ provider: this.provider.id, clips: results.length }, "All clips generated");
    return results;
  }
}
