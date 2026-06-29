import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { PipelineInput, PipelineProgress, PipelineResult } from "./index";
import { VideoRenderer } from "../services/videoRenderer";
import { VideoEditorAgent } from "../agents/videoEditor";
import { MOCK_SCENES, MOCK_NARRATION, MOCK_TIMESTAMPS } from "../test/fixtures";
import { AssetMatcherAgent } from "../agents/assetMatcher";

const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";

function makeSilentMp3(durationSeconds: number, outputPath: string): void {
  execSync(
    `"${FFMPEG}" -y -f lavfi -i anullsrc=r=44100:cl=mono -t ${durationSeconds} -q:a 9 -acodec libmp3lame "${outputPath}"`,
    { stdio: "pipe" }
  );
}

type ProgressCallback = (p: PipelineProgress) => void;

export async function runMockPipeline(
  input: PipelineInput,
  onProgress?: ProgressCallback
): Promise<PipelineResult> {
  const emit = (step: PipelineProgress["step"], message: string) =>
    onProgress?.({ step, message });

  const style = "Minimalist Tech Review";

  // Use the provided voice sample as the dummy audio for every scene
  const voicePath = input.voiceSamplePath;
  const audioDir = path.join(input.outputDir, "audio");
  if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });

  // Symlink / copy the sample audio to each scene slot so the renderer gets real files
  emit("audio", "Preparing dummy audio tracks");
  const voiceExists = fs.existsSync(voicePath);
  const audioPaths: string[] = MOCK_SCENES.map((s) => {
    const dest = path.join(audioDir, `scene_${s.sceneId}.mp3`);
    if (!fs.existsSync(dest)) {
      if (voiceExists) {
        fs.copyFileSync(voicePath, dest);
      } else {
        makeSilentMp3(s.durationEstimate, dest);
      }
    }
    return dest;
  });

  emit("render", `Rendering ${MOCK_SCENES.length} mock scenes`);
  const renderer  = new VideoRenderer(input.rendererOptions);
  const scenesDir = path.join(input.outputDir, "scenes");
  const silentOutputPath = path.join(input.outputDir, "final_silent.mp4");

  const assetMatcher  = new AssetMatcherAgent();
  const matchedScenes = assetMatcher.matchSceneAssets(MOCK_SCENES as any);

  const timestampsMap = Object.fromEntries(
    matchedScenes.map((s, i) => [s.sceneId, MOCK_TIMESTAMPS[i]])
  );

  const renderResult = await renderer.renderFull(
    matchedScenes as any,
    audioPaths,
    scenesDir,
    silentOutputPath,
    MOCK_NARRATION,
    timestampsMap,
    input.signal
  );

  return {
    topic: input.topic,
    style,
    rationale: "Mock mode — fixture data used; no live API calls were made.",
    sceneCount: MOCK_SCENES.length,
    totalEstimatedSeconds: MOCK_NARRATION.totalEstimatedSeconds,
    render: renderResult,
  };
}
