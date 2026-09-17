import fs from "fs";
import path from "path";
import { logger } from "../core/logger";
import { TopicResearcherAgent, type ManualResearch } from "../agents/topicResearcher";
import { VideoScriptWriterAgent, type DualScript } from "../agents/videoScriptWriter";
import { AudioProducer, type AudioProducerResult } from "./audioProducer";
import { VideoPromptExporter } from "./videoPromptExporter";
import { VideoClipGenerator, getVideoProvider, type GeneratedVideoClip } from "../services/video/clipGenerator";
import { withSpendScope } from "../core/spendScope";
import { topicRunCapUsd } from "../core/budgetGuard";
import { VideoStitcher } from "./videoStitcher";

// ── Types ─────────────────────────────────────────────────────────────────────

export type PipelineStage =
  | "researching"
  | "synthesizing"
  | "scripting"
  | "narrating"
  | "generating_videos"
  | "stitching_video"
  | "exporting"
  | "done"
  | "error";

export interface PipelineProgress {
  stage: PipelineStage;
  message: string;
  /** 0–100 */
  percent: number;
  /** Used when stage === 'narrating' or 'generating_videos' */
  itemsDone?: number;
  itemsTotal?: number;
}

export interface PipelineInput {
  topic: string;
  manualResearch?: ManualResearch[];
  /** Video backend for the clips ("xai", "pixverse"). Defaults to VIDEO_PROVIDER. */
  videoProvider?: string;
}

export interface PipelineResult {
  topic: string;
  /** The slug used for the output directory name */
  slug: string;
  outputDir: string;
  /** Absolute path to the stitched narration MP3 */
  audioPath: string;
  /** Absolute path to the final stitched video MP4 */
  finalVideoPath?: string;
  /** Individual scene video clips */
  clips: GeneratedVideoClip[];
  /** Absolute path to the video prompts HTML */
  htmlPath: string;
  /** Absolute path to the video prompts JSON */
  jsonPath: string;
  /** Absolute path to the saved research document */
  researchPath: string;
  /** The generated dual script */
  script: DualScript;
  audio: AudioProducerResult;
  totalDurationSeconds: number;
}

// ── Slug helper ───────────────────────────────────────────────────────────────

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

// ── Pipeline ──────────────────────────────────────────────────────────────────

export class TopicPipeline {
  private readonly outputBase: string;

  constructor(outputBase?: string) {
    this.outputBase = path.resolve(
      outputBase ?? process.env.OUTPUT_BASE ?? "./output"
    );
  }

  /**
   * Runs the full Topic → Research → Script → Audio → xAI Video Clips → Stitched Video pipeline.
   *
   * @param input       Topic + optional manually pasted research
   * @param onProgress  Called whenever a stage advances (for SSE / UI updates)
   */
  async run(
    input: PipelineInput,
    onProgress?: (progress: PipelineProgress) => void
  ): Promise<PipelineResult> {
    // Every paid call below is charged to this run and held to its own cap.
    const spendId = `topic:${slugify(input.topic)}:${Date.now()}`;
    return withSpendScope({ id: spendId, maxUsd: topicRunCapUsd() }, () => this.runScoped(input, onProgress));
  }

  private async runScoped(
    input: PipelineInput,
    onProgress?: (progress: PipelineProgress) => void
  ): Promise<PipelineResult> {
    const { topic, manualResearch = [] } = input;
    const slug = slugify(topic);
    // Resolved before anything is spent: a missing key should fail now, not
    // after research and narration have been paid for.
    const videoGen = new VideoClipGenerator(getVideoProvider(input.videoProvider));
    const outputDir = path.join(this.outputBase, slug);

    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    const emit = (stage: PipelineStage, message: string, percent: number, extra?: Partial<PipelineProgress>) => {
      logger.info({ stage, percent }, `TopicPipeline: ${message}`);
      onProgress?.({ stage, message, percent, ...extra });
    };

    // ── Step 1: Research ──────────────────────────────────────────────────────
    emit("researching", "Researching with Grok…", 5);

    const researcher = new TopicResearcherAgent();
    const { masterDoc } = await researcher.run({ topic, manualResearch });

    // Save research doc
    const researchPath = path.join(outputDir, "research.md");
    fs.writeFileSync(
      researchPath,
      `# Research: ${topic}\n\n_Generated: ${new Date().toISOString()}_\n\n---\n\n${masterDoc}`,
      "utf-8"
    );

    const hasSynthesis = manualResearch.length > 0;
    emit(
      hasSynthesis ? "synthesizing" : "scripting",
      hasSynthesis ? "Synthesizing research sources…" : "Research complete",
      20
    );

    // ── Step 2: Script generation ─────────────────────────────────────────────
    emit("scripting", "Writing dual script (6 scenes × 10s)…", 25);

    const scriptWriter = new VideoScriptWriterAgent();
    const script = await scriptWriter.run(topic, masterDoc);

    // Save script JSON
    const scriptPath = path.join(outputDir, "audio_script.json");
    fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2), "utf-8");

    // ── Step 3: Audio production ──────────────────────────────────────────────
    emit("narrating", "Generating narration via ElevenLabs…", 35, { itemsDone: 0, itemsTotal: 6 });

    const audioProducer = new AudioProducer();
    const audioResult = await audioProducer.produce(
      script.scenes,
      outputDir,
      (sceneId, total) => {
        const segPercent = 35 + Math.round((sceneId / total) * 15);
        emit("narrating", `Narrating scene ${sceneId} of ${total}…`, segPercent, {
          itemsDone: sceneId,
          itemsTotal: total,
        });
      }
    );

    // ── Step 4: Video clip generation ─────────────────────────────────────────
    emit("generating_videos", `Generating AI video clips via ${videoGen.provider.id}…`, 52, {
      itemsDone: 0,
      itemsTotal: script.scenes.length,
    });

    let clips: GeneratedVideoClip[] = [];

    try {
      clips = await videoGen.generateClips(
        script.scenes,
        audioResult.segments,
        outputDir,
        (completed, total, sceneId) => {
          const clipPercent = 52 + Math.round((completed / total) * 33);
          emit("generating_videos", `Generating video clip ${completed} of ${total} (scene ${sceneId})…`, clipPercent, {
            itemsDone: completed,
            itemsTotal: total,
          });
        }
      );
    } catch (videoErr: unknown) {
      const msg = videoErr instanceof Error ? videoErr.message : String(videoErr);
      logger.error({ err: msg }, "Video generation failed");
      throw new Error(`Video generation error: ${msg}`);
    }

    // ── Step 5: Video Stitching & Assembly ────────────────────────────────────
    emit("stitching_video", "Stitching clips and syncing narration audio…", 88);

    const stitcher = new VideoStitcher();
    let finalVideoPath: string | undefined;

    try {
      const stitchResult = await stitcher.stitch(clips, audioResult, outputDir);
      finalVideoPath = stitchResult.finalVideoPath;
    } catch (stitchErr: unknown) {
      const msg = stitchErr instanceof Error ? stitchErr.message : String(stitchErr);
      logger.error({ err: msg }, "Video stitching failed");
      throw new Error(`Video assembly error: ${msg}`);
    }

    // ── Step 6: Export prompts & HTML viewer ──────────────────────────────────
    emit("exporting", "Finalizing assets & prompt viewer…", 95);

    const exporter = new VideoPromptExporter();
    const { jsonPath, htmlPath } = exporter.export(script, audioResult, outputDir);

    emit("done", "Video generation complete!", 100);

    logger.info(
      { topic, slug, outputDir, audioPath: audioResult.audioPath, finalVideoPath, htmlPath },
      "TopicPipeline: complete"
    );

    return {
      topic,
      slug,
      outputDir,
      audioPath: audioResult.audioPath,
      finalVideoPath,
      clips,
      htmlPath,
      jsonPath,
      researchPath,
      script,
      audio: audioResult,
      totalDurationSeconds: audioResult.totalDurationSeconds,
    };
  }
}
