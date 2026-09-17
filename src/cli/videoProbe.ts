import path from "path";
import { config } from "dotenv";
config({ path: path.resolve(__dirname, "../../.env") });

// One real clip from one provider, to check a key and the API end to end.
// It costs money: a 5 s PixVerse v6 720p clip is about $0.20.
//
//   npm run video-probe -- --provider pixverse --seconds 5 --prompt "a lighthouse at dusk"
//
// The clip lands in output/video-probe/ and is charged to "video-probe" in the ledger.

/* eslint-disable @typescript-eslint/no-var-requires */
const { getVideoProvider, generateVideoClip } =
  require("../services/video/clipGenerator") as typeof import("../services/video/clipGenerator");
const { withSpendScope } = require("../core/spendScope") as typeof import("../core/spendScope");
/* eslint-enable @typescript-eslint/no-var-requires */

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const provider = getVideoProvider(arg("provider", process.env.VIDEO_PROVIDER ?? "pixverse"));
  const seconds = Number(arg("seconds", "5"));
  const prompt = arg("prompt", "A slow aerial shot of a lighthouse on a rocky coast at dusk, cinematic");
  const aspectRatio = arg("aspect", "9:16") as "9:16" | "16:9" | "1:1";
  const outputPath = path.resolve("output/video-probe", `${provider.id}-${Date.now()}.mp4`);

  console.log(`Provider ${provider.id}: ${seconds}s ${aspectRatio}, estimated $${provider.estimateUsd(seconds).toFixed(3)}`);
  const started = Date.now();
  const r = await withSpendScope({ id: "video-probe", maxUsd: 2 }, () =>
    generateVideoClip(provider, { prompt, aspectRatio, durationSeconds: seconds, outputPath }));
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(0)}s -> ${r.filePath}`);
  console.log(`Charged: ${r.charge.unitsUsed} ${r.charge.unitType} (request ${r.requestId})`);
}

main().catch((err: Error) => {
  console.error(`Video probe failed: ${err.message}`);
  process.exit(1);
});
