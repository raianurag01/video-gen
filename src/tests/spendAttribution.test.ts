import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { db } from "../core/sqlite";
import { callGemini } from "../core/geminiRetry";
import { withSpendScope } from "../core/spendScope";
import { checkScriptsAgainstPack } from "../pipeline/groundingCheck";
import { distillAndStore } from "../pipeline/agentMemory";
import { ResearcherAgent } from "../agents/researcher";
import { fetchWebContext } from "../agents/researcher/webContext";
import { ScriptwriterAgent } from "../agents/scriptWriter";
import { StyleDirectorAgent } from "../agents/styleDirector";
import { PublisherAgent } from "../agents/publisher";
import { MomentExtractorAgent } from "../agents/momentExtractor";
import { TopicResearcherAgent } from "../agents/topicResearcher";
import { VideoScriptWriterAgent } from "../agents/videoScriptWriter";
import { rankByAltText, rankByImage } from "../services/pexels";
import { generateLineArt, generateSceneImage } from "../services/imageGen";
import { composeScore } from "../services/musicComposer";
import { mediaSpendId } from "../server/routes/media";
import { SCRIPT, PACK } from "./routeHarness";

// ─────────────────────────────────────────────────────────────────────────────
// Every paid call must book a ledger row that names who it was spent on.
//
// Runtime, not a reading of the source: the providers are faked at the network
// edge (fetch), each paid path is driven once the way production calls it, and
// the ledger is compared with the requests that actually went out. A call that
// skips spend()/the ledger, or books with no draft or scope id, fails here no
// matter which file it lives in.
//
// The bug this locks out was real: the draft id was minted after research and
// scriptwriting had run, so a first upload's Gemini calls booked draftId=null
// and the per-draft cap could not trip however much the draft cost.
// ─────────────────────────────────────────────────────────────────────────────

const PAID_HOSTS = ["generativelanguage.googleapis.com", "api.elevenlabs.io", "api.x.ai"];
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

// Every faked LLM response reports this usage, so the ledger's token total is
// exactly predictable from the number of requests that went out.
const INPUT_TOKENS = 50;
const OUTPUT_TOKENS = 10;

type Calls = Record<string, number>;

/** Fakes every provider; returns the paid requests made so far, by host. */
function fakeProviders(t: TestContext, geminiText: () => string): () => Calls {
  const paid: Calls = {};
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const host = new URL(url).host;
    if (PAID_HOSTS.includes(host)) paid[host] = (paid[host] ?? 0) + 1;
    if (host === "generativelanguage.googleapis.com") {
      return json({
        candidates: [{ content: { parts: [{ text: geminiText() }, { inlineData: { mimeType: "image/png", data: PNG_1PX } }] } }],
        usageMetadata: { promptTokenCount: INPUT_TOKENS, candidatesTokenCount: OUTPUT_TOKENS, totalTokenCount: INPUT_TOKENS + OUTPUT_TOKENS },
      });
    }
    if (host === "api.x.ai") {
      return json({ choices: [{ message: { content: geminiText() } }], usage: { prompt_tokens: INPUT_TOKENS, completion_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS } });
    }
    if (host === "api.elevenlabs.io") {
      if (/with-timestamps/.test(url)) return json({ audio_base64: "AAAA", alignment: null });
      return new Response(Buffer.alloc(2048, 1), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    // Stock photos for the visual ranker: free to fetch, so not counted.
    return new Response(Buffer.from(PNG_1PX, "base64"), { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return () => ({ ...paid });
}

const total = (c: Calls) => Object.values(c).reduce((n, v) => n + v, 0);

const maxLedgerId = () => (db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM financial_ledger").get() as { n: number }).n;
const rowsSince = (rowid: number) =>
  db.prepare("SELECT draftId, provider, unitType, unitsUsed FROM financial_ledger WHERE rowid > ?").all(rowid) as
    Array<{ draftId: string | null; provider: string; unitType: string; unitsUsed: number }>;

const PHOTOS = [0, 1, 2].map((i) => ({
  id: i, width: 1080, height: 1920, url: `https://www.pexels.com/photo/${i}/`, alt: `photo ${i}`,
  src: { medium: `https://images.pexels.com/photos/${i}.jpeg`, large: `https://images.pexels.com/photos/${i}.jpeg` },
}));
const FULL_SCRIPT = {
  framework: "explainer",
  meta: { totalSeconds: 8, wordCount: 16, wpm: 150 },
  scenes: SCRIPT.scenes.map((s, i) => ({
    sceneId: s.sceneId,
    visual: { timestamp: i * 4, action: "Kettle on a stove", asset: "kettle", transition: "cut" },
    audio: { timestamp: i * 4, text: s.audio.text, emphasis: [], pauseAfter: 0.3 },
    speakerId: "host_A",
    voicePreset: "guide_energetic",
  })),
} as any;
const SOURCE = "Water boils at 100 °C at sea level. At altitude the air pressure is lower, so water boils at a lower temperature.";
const TRANSCRIPT = {
  words: [{ text: "Water", start: 0, end: 0.4 }, { text: "boils.", start: 0.4, end: 0.9 }],
  durationSeconds: 1,
} as any;

/**
 * Each paid path, called the way its production caller calls it: with the
 * draft id where the caller has one, under the scope the caller sets up where
 * it does not. `id` is what every row the path books must carry.
 */
const PATHS: Array<{ name: string; run: (id: string) => Promise<unknown>; created?: (out: unknown) => void }> = [
  { name: "callGemini", run: (id) => callGemini({ contents: "hi", draftId: id, maxRetries: 0 }) },
  { name: "grounding re-check", run: (id) => checkScriptsAgainstPack(PACK, { v1: SCRIPT as any }, id) },
  { name: "researcher", run: (id) => new ResearcherAgent().run({ sourceText: SOURCE }, { draftId: id }) },
  { name: "web context", run: (id) => fetchWebContext("boiling point", id) },
  { name: "script variants", run: (id) => new ScriptwriterAgent().generateVariants(SOURCE, undefined, undefined, null, undefined, id) },
  { name: "script revision", run: (id) => new ScriptwriterAgent().reviseScript(FULL_SCRIPT, "warmer", "explainer", "typography", id) },
  { name: "style recommendation", run: (id) => new StyleDirectorAgent().recommendStyle("boiling", SCRIPT as any, id) },
  { name: "style from research", run: (id) => new StyleDirectorAgent().recommendStyleFromResearch("boiling", id) },
  { name: "stock keywords", run: (id) => new StyleDirectorAgent().buildStockKeywords(SCRIPT as any, id) },
  { name: "music brief", run: (id) => new StyleDirectorAgent().buildMusicBrief("boiling", SCRIPT as any, "typography", id) },
  { name: "whiteboard plan", run: (id) => new StyleDirectorAgent().buildWhiteboardPlan(FULL_SCRIPT, undefined, id) },
  { name: "publish metadata", run: (id) => new PublisherAgent().generateMetadata("boiling", FULL_SCRIPT, "youtube" as any, undefined, id) },
  {
    name: "lesson distillation",
    run: (id) => distillAndStore({ source: "revise-script", provenance: { draftId: id }, feedbackText: "warmer", before: "a", after: "b" }),
  },
  { name: "alt-text ranking", run: (id) => rankByAltText(PHOTOS, "kettle", "boiling water", id) },
  { name: "visual ranking", run: (id) => rankByImage(PHOTOS, "kettle", "boiling water", id) },
  { name: "scene image", run: (id) => generateSceneImage(`kettle ${id}`, { draftId: id }), created: (p) => rmIf(p) },
  { name: "line art", run: (id) => generateLineArt(`kettle ${id}`, { draftId: id }), created: (p) => rmIf(p) },
  { name: "music", run: (id) => composeScore(`calm ${id}`, 30_000, id), created: (p) => rmIf(p) },
  // No draft exists for an uploaded video, so its routes run under a media scope.
  { name: "moments", run: (id) => withSpendScope({ id }, () => new MomentExtractorAgent().extract(TRANSCRIPT)) },
  // The topic pipeline scopes its whole run (topicPipeline.ts).
  { name: "topic research", run: (id) => withSpendScope({ id }, () => new TopicResearcherAgent().run({ topic: "boiling point" })) },
  { name: "topic script", run: (id) => withSpendScope({ id }, () => new VideoScriptWriterAgent().run("boiling point", "Water boils at 100 °C.")) },
];

function rmIf(p: unknown): void {
  if (typeof p === "string" && fs.existsSync(p)) fs.rmSync(p, { force: true });
}

test("every paid call books a ledger row under its draft or scope", async (t) => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  for (const k of ["GEMINI_API_KEY", "ELEVENLABS_API_KEY", "XAI_API_KEY", "PEXELS_API_KEY"]) process.env[k] = "test-key";
  process.env.STOCK_RANKER = "alt";
  const paidCalls = fakeProviders(t, () => "{}");

  for (const path of PATHS) {
    await t.test(path.name, async () => {
      const id = path.name === "moments" ? mediaSpendId(`attr-${Date.now()}`) : `attr-${path.name.replace(/\W+/g, "-")}-${Date.now()}`;
      const before = maxLedgerId();
      const callsBefore = paidCalls();
      // Fake responses fail most callers' schemas; the call was still made and
      // billed, which is all this test is about.
      const out = await path.run(id).catch(() => undefined);
      path.created?.(out);

      const after = paidCalls();
      const calls = (host: string) => (after[host] ?? 0) - (callsBefore[host] ?? 0);
      const rows = rowsSince(before);
      assert.ok(total(after) > total(callsBefore), `${path.name} made no paid call — the case no longer reaches its provider`);
      const unattributed = rows.filter((r) => r.draftId !== id);
      assert.deepEqual(unattributed, [], `${path.name} booked rows without its id`);

      // LLM calls: every request booked, once — by its tokens, or by the image
      // it returned for an image model. A meter may sum a batch into one row;
      // it may not drop or double a call.
      const units = (type: string) => rows.filter((r) => r.unitType === type).reduce((n, r) => n + r.unitsUsed, 0);
      const llmCalls = calls("generativelanguage.googleapis.com") + calls("api.x.ai");
      const booked = units("input_tokens") / INPUT_TOKENS + units("images");
      assert.equal(booked, llmCalls, `${path.name}: ${llmCalls} LLM call(s) but ${booked} booked`);
      // Voice and music bill by characters or seconds, so count rows instead.
      const voiceCalls = calls("api.elevenlabs.io");
      const voiceRows = rows.filter((r) => r.provider === "elevenlabs").length;
      assert.ok(voiceRows >= voiceCalls, `${path.name}: ${voiceCalls} ElevenLabs call(s) but ${voiceRows} row(s)`);
    });
  }
});

test("a cached image is served without a paid call, even with the budget spent", async (t) => {
  for (const k of ["GEMINI_API_KEY"]) {
    const prev = process.env[k];
    process.env[k] = "test-key";
    t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; });
  }
  const paidCalls = fakeProviders(t, () => "{}");
  const prompt = `cache probe ${Date.now()}`;
  const first = await generateSceneImage(prompt, { draftId: "cache-probe" });
  t.after(() => rmIf(first));
  assert.ok(first, "first call should produce an image");
  const calls = total(paidCalls());

  const again = await withSpendScope({ id: "cache-probe-spent", maxUsd: 0 }, () => generateSceneImage(prompt));
  assert.equal(again, first);
  assert.equal(total(paidCalls()), calls, "a cache hit must not call the provider");
});
