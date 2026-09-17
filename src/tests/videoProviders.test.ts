import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

// No real API is called: fetch is replaced for every test below.
process.env.PIXVERSE_API_KEY = "sk-test";
process.env.XAI_API_KEY = "xai-test";
process.env.USD_TO_INR_RATE = "100";
process.env.FINANCIAL_MAX_TOPIC_RUN_COST_USD = "1";

/* eslint-disable @typescript-eslint/no-var-requires */
const { PixverseProvider, pixverseCredits, pixverseDuration, PIXVERSE_USD_PER_CREDIT } =
  require("../services/video/pixverseProvider") as typeof import("../services/video/pixverseProvider");
const { XaiVideoProvider } = require("../services/video/xaiProvider") as typeof import("../services/video/xaiProvider");
const { generateVideoClip, getVideoProvider, VideoClipGenerator } =
  require("../services/video/clipGenerator") as typeof import("../services/video/clipGenerator");
const { withSpendScope } = require("../core/spendScope") as typeof import("../core/spendScope");
const { topicRunCapUsd } = require("../core/budgetGuard") as typeof import("../core/budgetGuard");
const { financialLedger } = require("../core/financialLedger") as typeof import("../core/financialLedger");
/* eslint-enable @typescript-eslint/no-var-requires */

type Handler = (url: string, init?: RequestInit) => { status?: number; json?: unknown; body?: Buffer };

const realFetch = globalThis.fetch;
function fakeFetch(handler: Handler) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const r = handler(url, init);
    const body = r.body ?? Buffer.from(JSON.stringify(r.json ?? {}));
    return new Response(new Uint8Array(body), { status: r.status ?? 200 });
  }) as typeof fetch;
  return calls;
}
test.afterEach(() => { globalThis.fetch = realFetch; });

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vg-video-")), "clip.mp4");
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const VIDEO = Buffer.from("fake mp4 bytes");

function pixverseHandler(statuses: number[]): Handler {
  return (url) => {
    if (url.endsWith("/openapi/v2/video/text/generate")) return { json: { ErrCode: 0, ErrMsg: "", Resp: { video_id: 42 } } };
    if (url.includes("/openapi/v2/video/result/42")) {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return { json: { ErrCode: 0, ErrMsg: "", Resp: { id: 42, status, url: status === 1 ? "https://cdn.example/42.mp4" : "" } } };
    }
    if (url === "https://cdn.example/42.mp4") return { body: VIDEO };
    return { status: 404, json: {} };
  };
}

test("PixVerse durations and credits follow the v6 price table", () => {
  assert.equal(pixverseDuration(0.2), 1);
  assert.equal(pixverseDuration(9.6), 10);
  assert.equal(pixverseDuration(40), 15);
  assert.equal(pixverseCredits("v6", "720p", 5), 45);
  assert.equal(pixverseCredits("v6", "1080p", 5), 90);
  assert.equal(pixverseCredits("v5.5", "360p", 5), 115, "unmodelled models charge the dearest rate");
  assert.ok(Math.abs(45 * PIXVERSE_USD_PER_CREDIT - 0.2) < 1e-9, "$1 buys five 5s 720p clips");
});

test("PixVerse: submit, poll until done, download, charge credits", async () => {
  const calls = fakeFetch(pixverseHandler([5, 5, 1]));
  const out = tmp();
  const r = await new PixverseProvider({ pollMs: 1 }).generate({
    prompt: "a lighthouse at dusk", aspectRatio: "9:16", durationSeconds: 6.4, outputPath: out,
  });
  assert.equal(r.requestId, "42");
  assert.equal(r.durationSeconds, 6);
  assert.deepEqual(fs.readFileSync(out), VIDEO);
  assert.deepEqual({ ...r.charge, metadata: undefined },
    { modelOrAction: "credits", unitsUsed: 54, unitType: "credits", metadata: undefined });

  const submit = calls[0];
  const headers = submit.init?.headers as Record<string, string>;
  assert.equal(headers["API-KEY"], "sk-test");
  assert.match(headers["Ai-trace-id"], /^[0-9a-f-]{36}$/);
  assert.deepEqual(JSON.parse(String(submit.init?.body)),
    { model: "v6", prompt: "a lighthouse at dusk", aspect_ratio: "9:16", duration: 6, quality: "720p" });
  const traceIds = calls.filter((c) => c.url.includes("pixverse")).map((c) => (c.init?.headers as Record<string, string>)["Ai-trace-id"]);
  assert.equal(new Set(traceIds).size, traceIds.length, "every request gets its own trace id");
});

test("PixVerse: moderation and failure statuses are errors", async () => {
  fakeFetch(pixverseHandler([7]));
  await assert.rejects(new PixverseProvider({ pollMs: 1 }).generate({
    prompt: "x", aspectRatio: "9:16", durationSeconds: 5, outputPath: tmp(),
  }), /moderation/);
  fakeFetch(pixverseHandler([8]));
  await assert.rejects(new PixverseProvider({ pollMs: 1 }).generate({
    prompt: "x", aspectRatio: "9:16", durationSeconds: 5, outputPath: tmp(),
  }), /status 8/);
});

test("PixVerse: an API error envelope is reported", async () => {
  fakeFetch(() => ({ json: { ErrCode: 500043, ErrMsg: "insufficient credits" } }));
  await assert.rejects(new PixverseProvider({ pollMs: 1 }).generate({
    prompt: "x", aspectRatio: "9:16", durationSeconds: 5, outputPath: tmp(),
  }), /ErrCode 500043\): insufficient credits/);
});

test("xAI provider keeps its request shape", async () => {
  const calls = fakeFetch((url) => {
    if (url.endsWith("/videos/generations")) return { json: { request_id: "r1" } };
    if (url.endsWith("/videos/r1")) return { json: { status: "done", video: { url: "https://cdn.example/r1.mp4", duration: 8 } } };
    if (url === "https://cdn.example/r1.mp4") return { body: VIDEO };
    return { status: 404 };
  });
  const r = await new XaiVideoProvider({ pollMs: 1 }).generate({
    prompt: "p", aspectRatio: "9:16", durationSeconds: 7, outputPath: tmp(),
  });
  assert.equal(r.charge.unitsUsed, 8, "billed on the duration xAI reports");
  assert.equal(r.durationSeconds, 7);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)),
    { model: "grok-imagine-video-1.5", prompt: "p", aspect_ratio: "9:16" });
});

test("generateVideoClip records the charge, even when the download fails", async () => {
  const id = uniq("clip");
  fakeFetch((url) => {
    if (url.endsWith("/text/generate")) return { json: { ErrCode: 0, ErrMsg: "", Resp: { video_id: 42 } } };
    if (url.includes("/video/result/42")) return { json: { ErrCode: 0, ErrMsg: "", Resp: { status: 1, url: "https://cdn.example/gone.mp4" } } };
    return { status: 500 };
  });
  await withSpendScope({ id, maxUsd: 10 }, async () => {
    await assert.rejects(generateVideoClip(new PixverseProvider({ pollMs: 1 }), {
      prompt: "x", aspectRatio: "9:16", durationSeconds: 5, outputPath: tmp(),
    }), /download/);
  });
  const rows = financialLedger.getTransactionsByDraft(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "pixverse");
  assert.equal(rows[0].unitsUsed, 45);
  assert.equal(rows[0].isUnregistered, false, "the credit price is in the catalog");
  assert.ok(Math.abs(rows[0].totalCostUsd - 0.2) < 1e-9);
});

test("the batch is checked against the run cap before any clip is made", async () => {
  const calls = fakeFetch(pixverseHandler([1]));
  const scenes = Array.from({ length: 6 }, (_, i) => ({ sceneId: i + 1, videoPrompt: "p" })) as never[];
  const segments = scenes.map((_, i) => ({ sceneId: i + 1, durationSeconds: 10 })) as never[];
  // 6 x 10s x 9 credits = 540 credits = $2.40, over the $1 run cap set above.
  await withSpendScope({ id: uniq("topic"), maxUsd: topicRunCapUsd() }, async () => {
    await assert.rejects(
      new VideoClipGenerator(new PixverseProvider({ pollMs: 1 })).generateClips(scenes, segments, path.dirname(tmp())),
      /BUDGET_CAP_EXCEEDED/
    );
  });
  assert.equal(calls.length, 0, "nothing was submitted");
});

test("provider selection", () => {
  assert.equal(getVideoProvider("PixVerse").id, "pixverse");
  assert.equal(getVideoProvider("xai").id, "xai");
  assert.throws(() => getVideoProvider("sora"), /Unknown video provider/);
  const saved = process.env.PIXVERSE_API_KEY;
  delete process.env.PIXVERSE_API_KEY;
  const legacy = process.env.PIXVERSE6;
  delete process.env.PIXVERSE6;
  try {
    assert.throws(() => getVideoProvider("pixverse"), /no API key/);
    process.env.PIXVERSE6 = "sk-legacy";
    assert.equal(getVideoProvider("pixverse").id, "pixverse", "the key's original name still works");
  } finally {
    process.env.PIXVERSE_API_KEY = saved;
    if (legacy === undefined) delete process.env.PIXVERSE6; else process.env.PIXVERSE6 = legacy;
  }
});
