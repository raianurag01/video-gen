import fs from "fs";
import path from "path";
import { Researcher } from "../agents/researcher";
import { VideoOrchestrator } from "../agents/orchestrator";
import { Narrator } from "../agents/narrator";
import { ElevenLabsService } from "../services/elevenlabs";
import { VideoRenderer, RendererOptions, RenderResult } from "../services/videoRenderer";
import { AssetMatcherAgent } from "../agents/assetMatcher";

export interface PipelineInput {
  topic: string;
  voiceSamplePath: string;
  voiceName: string;
  outputDir: string;
  rendererOptions?: RendererOptions;
  signal?: AbortSignal;
}

export interface PipelineResult {
  topic: string;
  style: string;
  rationale: string;
  sceneCount: number;
  totalEstimatedSeconds: number;
  render: RenderResult;
}

export interface PipelineProgress {
  step: "research" | "analyze" | "script" | "narrate" | "voice_clone" | "audio" | "render" | "cleanup";
  message: string;
}

type ProgressCallback = (p: PipelineProgress) => void;

export async function runPipeline(
  input: PipelineInput,
  onProgress?: ProgressCallback
): Promise<PipelineResult> {
  const emit = (step: PipelineProgress["step"], message: string) =>
    onProgress?.({ step, message });

  const researcher    = new Researcher();
  const orchestrator  = new VideoOrchestrator();
  const narrator      = new Narrator();
  const tts           = new ElevenLabsService();
  const renderer      = new VideoRenderer(input.rendererOptions);
  const assetMatcher  = new AssetMatcherAgent();

  // 1. Research → plain-text file content
  emit("research", `Researching: ${input.topic}`);
  const researchOutput = await researcher.research(input.topic);
  const fileContent    = await researcher.toFileContent(researchOutput);

  // 2. Classify style
  emit("analyze", "Classifying content style");
  const { classification: style, rationale } = await orchestrator.analyzeResearch(fileContent);

  // 3. Generate scene script
  emit("script", `Generating script — style: ${style}`);
  const rawScenes = await orchestrator.generateScript(fileContent, style);
  const scenes    = assetMatcher.matchSceneAssets(rawScenes as any) as typeof rawScenes;

  // 4. Narrate scenes
  emit("narrate", `Narrating ${scenes.length} scenes`);
  const narration = await narrator.narrate(scenes, style);

  // 5. Clone voice
  emit("voice_clone", `Cloning voice: ${input.voiceSamplePath}`);
  const voiceId = await tts.cloneUserVoice(input.voiceSamplePath, input.voiceName);

  // 6. Generate per-scene audio + collect timestamps
  emit("audio", `Synthesising ${narration.lines.length} audio tracks`);
  const audioDir = path.join(input.outputDir, "audio");
  const audioPaths: string[] = [];
  const timestampsByScene = new Map<number, unknown>();

  for (const line of narration.lines) {
    const audioPath = path.join(audioDir, `scene_${line.sceneId}.mp3`);
    const { timestamps } = await tts.generateNarration(line.plainText, voiceId, audioPath);
    audioPaths.push(audioPath);
    timestampsByScene.set(line.sceneId, timestamps);
  }

  // Align audio paths to scene order
  const audioBySceneId = new Map(narration.lines.map((l, i) => [l.sceneId, audioPaths[i]]));
  const orderedAudioPaths = scenes.map((s) => {
    const p = audioBySceneId.get(s.sceneId);
    if (!p) throw new Error(`No audio for sceneId ${s.sceneId}`);
    return p;
  });

  // 7. Render
  emit("render", `Rendering ${scenes.length} scenes`);
  const scenesDir   = path.join(input.outputDir, "scenes");
  const finalOutput = path.join(input.outputDir, "final.mp4");

  const renderResult = await renderer.renderFull(
    scenes,
    orderedAudioPaths,
    scenesDir,
    finalOutput,
    narration,
    Object.fromEntries(timestampsByScene),
    input.signal
  );

  // 8. Clean up per-scene MP4 artifacts
  emit("cleanup", "Removing temporary scene files");
  try {
    const sceneFiles = scenes.map((s) => path.join(path.resolve(scenesDir), `scene_${s.sceneId}.mp4`));
    for (const f of sceneFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    const resolvedScenesDir = path.resolve(scenesDir);
    if (fs.existsSync(resolvedScenesDir) && fs.readdirSync(resolvedScenesDir).length === 0) {
      fs.rmdirSync(resolvedScenesDir);
    }
  } catch {
    // Non-fatal — final video already written
  }

  return {
    topic: researchOutput.topic,
    style,
    rationale,
    sceneCount: scenes.length,
    totalEstimatedSeconds: narration.totalEstimatedSeconds,
    render: renderResult,
  };
}
