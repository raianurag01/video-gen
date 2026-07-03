import path from "path";
import { config } from "dotenv";

// Load .env from project root BEFORE importing modules that construct API
// clients (Anthropic, ElevenLabs) at module scope — those clients capture
// process.env.* at import time, so config() must run first.
config({ path: path.resolve(__dirname, "../.env") });

import fs from "fs";
import { runPipeline, PipelineInput, PipelineProgress } from "./pipeline";
import { runMockPipeline } from "./pipeline/mock";
import { scaffoldLocalAssets } from "./test/setupAssets";
import { JobQueueManager } from "./pipeline/queue";
import { startServer } from "./server/index";
import { startMcpServer } from "./mcp/index";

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
  const args      = process.argv.slice(2);
  const queueTest = hasFlag(args, "--queue-test");
  const server    = hasFlag(args, "--server");
  const mcp       = hasFlag(args, "--mcp");

  // Server and MCP modes don't require --topic / --voice / --output
  if (server || mcp) {
    const voice  = getArg(args, "--voice")  ?? "./samples/my-voice.mp3";
    const output = getArg(args, "--output") ?? "./output";
    const mock   = hasFlag(args, "--mock");
    if (mock) await scaffoldLocalAssets();

    if (mcp) {
      startMcpServer({
        voicePath:  path.resolve(voice),
        outputBase: path.resolve(output),
        mock,
        voiceName:  getArg(args, "--voice-name") ?? "my-voice",
      });
    } else {
      startServer({
        voicePath:  path.resolve(voice),
        outputBase: path.resolve(output),
        mock,
        voiceName:  getArg(args, "--voice-name") ?? "my-voice",
      });
    }
    return;
  }

  const { input, mock } = parseArgs(process.argv);

  if (!mock) {
    assertEnv("ANTHROPIC_API_KEY", "ELEVENLABS_API_KEY");
  }

  if (mock) await scaffoldLocalAssets();

  if (queueTest) {
    const TOPICS = [
      "The Rise of WebAssembly",
      "How Rust Rewrote Systems Programming",
      "The Future of Edge Computing",
    ];

    const queue = new JobQueueManager({
      voicePath:  input.voiceSamplePath,
      outputBase: input.outputDir,
      mock,
      voiceName:  input.voiceName,
    });

    console.log("\nQueue Test — enqueuing 3 jobs simultaneously\n");
    const ids = TOPICS.map((topic) => {
      const id = queue.addJob(topic);
      console.log(`  enqueued [${id.slice(0, 8)}] "${topic}"`);
      return id;
    });

    // Poll until all jobs are settled
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        const jobs = queue.allJobs();
        const done = jobs.every((j) => j.status === "completed" || j.status === "failed");
        if (!done) return;
        clearInterval(iv);
        console.log("\nAll jobs settled:");
        for (const j of jobs) {
          const out = j.outputPath ?? j.error ?? "-";
          console.log(`  [${j.id.slice(0, 8)}] ${j.status.padEnd(10)} ${out}`);
        }
        resolve();
      }, 500);
    });

    return;
  }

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
