import path from "path";
import { Researcher } from "../agents/researcher";
import { VideoOrchestrator } from "../agents/orchestrator";
import { Narrator } from "../agents/narrator";
import { ElevenLabsService } from "../services/elevenlabs";
import { VideoRenderer, RendererOptions, RenderResult } from "../services/videoRenderer";

export interface PipelineInput {
  topic: string;
  voiceSamplePath: string;
  voiceName: string;
  outputDir: string;
  rendererOptions?: RendererOptions;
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
  step: "research" | "analyze" | "script" | "narrate" | "voice_clone" | "audio" | "render";
  message: string;
}

type ProgressCallback = (progress: PipelineProgress) => void;

export async function runPipeline(
  input: PipelineInput,
  onProgress?: ProgressCallback
): Promise<PipelineResult> {
  const emit = (step: PipelineProgress["step"], message: string) =>
    onProgress?.({ step, message });

  const researcher = new Researcher();
  const orchestrator = new VideoOrchestrator();
  const narrator = new Narrator();
  const tts = new ElevenLabsService();
  const renderer = new VideoRenderer(input.rendererOptions);

  // 1. Research
  emit("research", `Researching topic: ${input.topic}`);
  const researchOutput = await researcher.research(input.topic);
  const fileContent = await researcher.toFileContent(researchOutput);

  // 2. Analyze style
  emit("analyze", "Analyzing content structure and classifying style");
  const { classification: style, rationale } =
    await orchestrator.analyzeResearch(fileContent);

  // 3. Generate script
  emit("script", `Generating script in style: ${style}`);
  const scenes = await orchestrator.generateScript(fileContent, style);

  // 4. Narrate
  emit("narrate", `Narrating ${scenes.length} scenes`);
  const narration = await narrator.narrate(scenes, style);

  // 5. Clone voice
  emit("voice_clone", `Cloning voice from: ${input.voiceSamplePath}`);
  const voiceId = await tts.cloneUserVoice(input.voiceSamplePath, input.voiceName);

  // 6. Generate audio per scene
  emit("audio", `Generating audio for ${narration.lines.length} narration lines`);
  const audioDir = path.join(input.outputDir, "audio");
  const audioPaths: string[] = [];
  const timestampsByScene = new Map<number, unknown>();

  for (const line of narration.lines) {
    const audioPath = path.join(audioDir, `scene_${line.sceneId}.mp3`);
    const { timestamps } = await tts.generateNarration(line.plainText, voiceId, audioPath);
    audioPaths.push(audioPath);
    timestampsByScene.set(line.sceneId, timestamps);
  }

  // Align scenes to audio paths (narration lines may be reordered by sceneId)
  const audioBySceneId = new Map(
    narration.lines.map((l, i) => [l.sceneId, audioPaths[i]])
  );
  const orderedAudioPaths = scenes.map((s) => {
    const p = audioBySceneId.get(s.sceneId);
    if (!p) throw new Error(`No audio generated for sceneId ${s.sceneId}`);
    return p;
  });

  // 7. Render
  emit("render", `Rendering ${scenes.length} scenes to video`);
  const scenesDir = path.join(input.outputDir, "scenes");
  const finalOutput = path.join(input.outputDir, "final.mp4");
  const renderResult = await renderer.renderFull(
    scenes,
    orderedAudioPaths,
    scenesDir,
    finalOutput,
    narration,
    Object.fromEntries(timestampsByScene)
  );

  return {
    topic: researchOutput.topic,
    style,
    rationale,
    sceneCount: scenes.length,
    totalEstimatedSeconds: narration.totalEstimatedSeconds,
    render: renderResult,
  };
}
