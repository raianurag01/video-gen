import "dotenv/config";
import fs from "fs";
import path from "path";

// ─────────────────────────────────────────────────────────────────────────────
// One-shot chapter video for the Sharpen pitch/demo.
//
// The draft-based dashboard flow already supports everything this needs —
// whiteboard style and 16:9 landscape are both real, tested options on the
// existing /jobs/* routes. Nobody had scripted the sequence as a single call
// yet, so this does that: chapter text in, whiteboard-style 16:9 mp4 out.
//
//   npm run sharpen-demo -- --topic "Understanding Debit and Credit Rules" \
//     --file "./chapter-source.txt"
//
// From PowerShell use `npm.cmd run sharpen-demo -- …` or
// `npx ts-node src/cli/sharpenDemo.ts …` — npm.ps1 drops the `--`, so npm
// swallows --topic/--file and the script never sees them.
//
// Requires the dev server running first: npm run dev
// ─────────────────────────────────────────────────────────────────────────────

// Same fallback render.ts uses when a draft has no voice picked.
const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";
const POLL_MS = 5000;

interface Args {
  topic: string;
  sourceText: string;
  baseUrl: string;
  voiceId: string;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const topic = get("--topic");
  if (!topic) {
    console.error('Missing --topic "Chapter title / concept"');
    process.exit(1);
  }

  const filePath = get("--file");
  const inlineText = get("--text");
  let sourceText: string | undefined;
  if (filePath) {
    sourceText = fs.readFileSync(path.resolve(filePath), "utf-8");
  } else if (inlineText) {
    sourceText = inlineText;
  }
  if (!sourceText || !sourceText.trim()) {
    console.error("Provide chapter content via --file <path> or --text \"...\"");
    process.exit(1);
  }

  const baseUrl = get("--base-url") ?? process.env.VIDEO_GEN_SERVER_URL ?? "http://localhost:3000";
  const voiceId = get("--voice") ?? process.env.ELEVENLABS_VOICE_ID ?? DEFAULT_VOICE_ID;

  return { topic, sourceText, baseUrl, voiceId };
}

async function postJson<T>(baseUrl: string, route: string, body: unknown): Promise<T> {
  const res = await fetch(`${baseUrl}/api${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`${route} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json as T;
}

async function getJson<T>(baseUrl: string, route: string): Promise<T> {
  const res = await fetch(`${baseUrl}/api${route}`);
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`${route} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json as T;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const { topic, sourceText, baseUrl, voiceId } = parseArgs();

  console.log(`[1/7] Researching + drafting script for "${topic}" (whiteboard, 16:9)…`);
  // /jobs/research has no topic field — it derives one from the text — so the
  // chapter title rides along as a heading to keep the script anchored to it.
  const researchRes = await postJson<{
    draft: { id: string; activeVariantId: string | null };
  }>(baseUrl, "/jobs/research", {
    sourceText: `Chapter: ${topic}\n\n${sourceText}`,
    styleType: "whiteboard",
    platform: "general",
    deliveryPreset: "fullscreen_video",
  });
  const draftId = researchRes.draft.id;
  const variantId = researchRes.draft.activeVariantId;
  if (!variantId) throw new Error("Research produced no script variant to work with.");
  console.log(`      draftId=${draftId} variantId=${variantId}`);

  console.log("[2/7] Building whiteboard style plan…");
  const planRes = await postJson<{ plan: Record<string, unknown> }>(
    baseUrl,
    "/jobs/generate-style-plan",
    { draftId }
  );

  console.log("[3/7] Confirming style…");
  await postJson(baseUrl, "/jobs/confirm-style", { draftId, plan: planRes.plan });

  console.log("[4/7] Generating narration voiceover…");
  await postJson(baseUrl, "/jobs/generate-voice", { draftId, variantId, voiceId });

  // generate-voice answers 202 and synthesises in the background; rendering
  // before it lands would render without narration.
  console.log("[5/7] Waiting for voiceover to finish…");
  for (let i = 0; ; i++) {
    const audio = await getJson<{ audioStatus: string; audioError: string | null }>(
      baseUrl,
      `/jobs/audio-status/${draftId}`
    );
    if (audio.audioStatus === "ready") break;
    if (audio.audioStatus === "failed") throw new Error(`Voiceover failed: ${audio.audioError}`);
    if (i >= 120) throw new Error("Voiceover did not finish within the wait window.");
    await sleep(POLL_MS);
  }

  console.log("[6/7] Rendering final 16:9 video (this takes a few minutes)…");
  await postJson(baseUrl, "/jobs/render-video", { draftId, size: "16:9" });

  console.log("[7/7] Waiting for render to finish…");
  let renderPath: string | null = null;
  for (let i = 0; i < 360; i++) {
    await sleep(POLL_MS);
    const status = await getJson<{ renderStatus: string; renderPath: string | null; renderError: string | null }>(
      baseUrl,
      `/jobs/render-status/${draftId}`
    );

    if (status.renderStatus === "done") {
      renderPath = status.renderPath;
      break;
    }
    if (status.renderStatus === "failed") {
      throw new Error(`Render failed: ${status.renderError}`);
    }
    console.log(`      still rendering… (${status.renderStatus})`);
  }

  if (!renderPath) throw new Error("Render did not finish within the wait window.");

  console.log("\nDone.");
  console.log(`draftId:     ${draftId}`);
  console.log(`final video: ${renderPath}`);
  console.log(`on disk:     output/${draftId}/final_render.mp4`);
}

main().catch((err) => {
  console.error("\n[sharpen-demo] failed:", err.message ?? err);
  process.exit(1);
});
