import path from "path";
import { config } from "dotenv";

// Load .env from project root BEFORE importing modules that construct API
// clients (GoogleGenAI, ElevenLabs) at module scope — those clients capture
// process.env.* at import time, so config() must run first.
config({ path: path.resolve(__dirname, "../.env") });

process.on("unhandledRejection", (reason) => {
  console.error("[CRITICAL] Unhandled Rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[CRITICAL] Uncaught Exception:", error);
});

import { scaffoldLocalAssets } from "./test/setupAssets";
import { JobQueueManager } from "./pipeline/queue";
import { startServer } from "./server/index";
import { startMcpServer } from "./mcp/index";

function usage(): never {
  console.error(`
Usage: ts-node src/index.ts [options]

Options:
  --server                  Start the Express web server (default)
  --mcp                     Start the Model Context Protocol (MCP) server
  --voice        <string>   Path to a local voice sample audio file (default: "./samples/my-voice.mp3")
  --output       <string>   Directory for job state/assets (default: "./output")
  --voice-name   <string>   Label for cloned voice (default: "my-voice")
  --mock                    Bypass live API calls using hardcoded fixture data
  --queue-test              Run queue test (creates 3 concurrent jobs)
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

async function main(): Promise<void> {
  const args      = process.argv.slice(2);
  const queueTest = hasFlag(args, "--queue-test");
  const server    = hasFlag(args, "--server") || (!hasFlag(args, "--mcp") && !queueTest);
  const mcp       = hasFlag(args, "--mcp");

  const voice  = getArg(args, "--voice")  ?? "./samples/my-voice.mp3";
  const output = getArg(args, "--output") ?? "./output";
  const mock   = hasFlag(args, "--mock");

  if (mock) {
    await scaffoldLocalAssets();
  }

  if (queueTest) {
    const TOPICS = [
      "The Rise of WebAssembly",
      "How Rust Rewrote Systems Programming",
      "The Future of Edge Computing",
    ];

    const queue = new JobQueueManager({
      voicePath:  path.resolve(voice),
      outputBase: path.resolve(output),
      mock,
      voiceName:  getArg(args, "--voice-name") ?? "my-voice",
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

  if (mcp) {
    startMcpServer({
      voicePath:  path.resolve(voice),
      outputBase: path.resolve(output),
      mock,
      voiceName:  getArg(args, "--voice-name") ?? "my-voice",
    });
  } else if (server) {
    startServer({
      voicePath:  path.resolve(voice),
      outputBase: path.resolve(output),
      mock,
      voiceName:  getArg(args, "--voice-name") ?? "my-voice",
    });
  }
}

main().catch((err: Error) => {
  console.error(`\nRuntime failed: ${err.message}`);
  process.exit(1);
});
