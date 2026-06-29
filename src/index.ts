import path from "path";
import fs from "fs";
import { config } from "dotenv";
import { runPipeline, PipelineInput, PipelineProgress } from "./pipeline";
import { runMockPipeline } from "./pipeline/mock";
import { scaffoldLocalAssets } from "./test/setupAssets";

// Load .env from project root
config({ path: path.resolve(__dirname, "../.env") });

function usage(): never {
  console.error(`
Usage: ts-node src/index.ts [options]

Required:
  --topic        <string>   Topic to research and generate a video about
  --voice        <string>   Path to a local voice sample audio file (MP3/WAV)
  --output       <string>   Directory to write audio and final video

Optional:
  --voice-name   <string>   Label for the cloned voice  (default: "my-voice")
  --avatar       <string>   Path to an avatar image file
  --mock                    Bypass all live API calls; use hardcoded fixture data
`);
  process.exit(1);
}

function getArg(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function parseArgs(argv: string[]): { input: PipelineInput; mock: boolean } {
  const args  = argv.slice(2);
  const topic = getArg(args, "--topic");
  const voice = getArg(args, "--voice");
  const output = getArg(args, "--output");
  const mock = hasFlag(args, "--mock");

  if (!topic || !voice || !output) usage();

  const resolvedVoice = path.resolve(voice!);
  if (!mock && !fs.existsSync(resolvedVoice)) {
    console.error(`Error: voice file not found: ${resolvedVoice}`);
    process.exit(1);
  }

  return {
    mock,
    input: {
      topic: topic!,
      voiceSamplePath: resolvedVoice,
      voiceName: getArg(args, "--voice-name") ?? "my-voice",
      outputDir: path.resolve(output!),
      rendererOptions: {
        avatarPath: getArg(args, "--avatar"),
      },
    },
  };
}

function onProgress(p: PipelineProgress): void {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [${p.step.padEnd(11)}] ${p.message}`);
}

function assertEnv(...keys: string[]): void {
  const missing = keys.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Missing required environment variables: ${missing.join(", ")}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const { input, mock } = parseArgs(process.argv);

  if (!mock) {
    assertEnv("ANTHROPIC_API_KEY", "ELEVENLABS_API_KEY");
  }

  if (mock) await scaffoldLocalAssets();

  console.log(`\nVideo Gen — topic: "${input.topic}"${mock ? " [MOCK MODE]" : ""}\n`);

  const result = mock
    ? await runMockPipeline(input, onProgress)
    : await runPipeline(input, onProgress);

  console.log(`
Done.
  Style       : ${result.style}
  Rationale   : ${result.rationale}
  Scenes      : ${result.sceneCount}
  Est. length : ${result.totalEstimatedSeconds}s
  Output      : ${result.render.outputFile}
  Duration    : ${result.render.durationSeconds.toFixed(1)}s
`);
}

main().catch((err: Error) => {
  console.error(`\nPipeline failed: ${err.message}`);
  process.exit(1);
});
