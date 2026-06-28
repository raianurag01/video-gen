import path from "path";
import { runPipeline, PipelineInput, PipelineProgress } from "./pipeline";

function usage(): void {
  console.error(`
Usage: ts-node src/index.ts [options]

Required:
  --topic        <string>   Topic to research and generate a video about
  --voice        <string>   Path to a local voice sample audio file
  --output       <string>   Directory to write audio, scenes, and final video

Optional:
  --voice-name   <string>   Label for the cloned voice  (default: "my-voice")
  --avatar       <string>   Path to an avatar image file (optional)
`);
}

function parseArgs(argv: string[]): PipelineInput | null {
  const args = argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : undefined;
  };

  const topic = get("--topic");
  const voice = get("--voice");
  const output = get("--output");

  if (!topic || !voice || !output) return null;

  return {
    topic,
    voiceSamplePath: voice,
    voiceName: get("--voice-name") ?? "my-voice",
    outputDir: path.resolve(output),
    rendererOptions: {
      avatarPath: get("--avatar"),
    },
  };
}

function onProgress(p: PipelineProgress): void {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [${p.step.padEnd(11)}] ${p.message}`);
}

async function main(): Promise<void> {
  const input = parseArgs(process.argv);
  if (!input) {
    usage();
    process.exit(1);
  }

  console.log(`\nVideo Gen — topic: "${input.topic}"\n`);

  try {
    const result = await runPipeline(input, onProgress);

    console.log(`
Done.
  Style       : ${result.style}
  Rationale   : ${result.rationale}
  Scenes      : ${result.sceneCount}
  Est. length : ${result.totalEstimatedSeconds}s
  Output      : ${result.render.outputFile}
  Duration    : ${result.render.durationSeconds.toFixed(1)}s
`);
  } catch (err) {
    console.error(`\nPipeline failed: ${(err as Error).message}`);
    process.exit(1);
  }
}

main();
