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
  const mcp    = hasFlag(args, "--mcp");

  const voice  = getArg(args, "--voice")  ?? "./samples/my-voice.mp3";
  const output = getArg(args, "--output") ?? "./output";
  const mock   = hasFlag(args, "--mock");

  if (mock) {
    await scaffoldLocalAssets();
  }

  if (mcp) {
    startMcpServer();
  } else {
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
