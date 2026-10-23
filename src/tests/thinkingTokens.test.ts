import test from "node:test";
import assert from "node:assert/strict";
import * as gemini from "../core/gemini";
import { callGemini } from "../core/geminiRetry";
import { recordGeminiUsage } from "../core/budgetGuard";
import { fetchWebContext } from "../agents/researcher/webContext";
import { financialLedger } from "../core/financialLedger";
import { stub } from "./routeHarness";

// The usageMetadata shape gemini-3.6-flash returned for a one-word answer
// (measured 2026-10-21): almost all of the billed output is thinking.
const USAGE = { promptTokenCount: 12, candidatesTokenCount: 1, thoughtsTokenCount: 187, totalTokenCount: 200 };

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const units = (draftId: string, suffix: string) =>
  financialLedger.getTransactionsByDraft(draftId).filter((r) => r.modelOrAction.endsWith(suffix)).map((r) => r.unitsUsed);

function fakeGemini(t: import("node:test").TestContext, response: object) {
  stub(t, gemini, "getGeminiClient", (() => ({ models: { generateContent: async () => response } })) as any);
}

test("callGemini books thinking tokens as output", async (t) => {
  fakeGemini(t, { text: '{"ok":true}', usageMetadata: USAGE });
  const draftId = uniq("think");
  await callGemini({ contents: "Is 17 prime?", draftId });
  assert.deepEqual(units(draftId, ":input"), [12]);
  assert.deepEqual(units(draftId, ":output"), [188]);
});

test("recordGeminiUsage books thinking tokens as output", () => {
  const draftId = uniq("think-direct");
  recordGeminiUsage("gemini-3.6-flash", USAGE, "videoRenderer", "video_critique", draftId);
  assert.deepEqual(units(draftId, ":output"), [188]);
});

test("a search-grounded request books its tokens, thinking and the search fee", async (t) => {
  fakeGemini(t, {
    text: "Recent figures show…",
    usageMetadata: USAGE,
    candidates: [{ groundingMetadata: { webSearchQueries: ["boiling point altitude"], groundingChunks: [{ web: { uri: "https://a.example/x" } }] } }],
  });
  const draftId = uniq("search");
  const ctx = await fetchWebContext("Boiling point", draftId);
  assert.deepEqual(ctx?.citations, ["https://a.example/x"]);
  assert.deepEqual(units(draftId, ":output"), [188]);
  const fee = financialLedger.getTransactionsByDraft(draftId).filter((r) => r.modelOrAction === "google_search_grounding");
  assert.equal(fee.length, 1);
  assert.equal(fee[0].isUnregistered, false, "the search fee has a catalog rate");
});

test("a request that did not search pays no search fee", async (t) => {
  fakeGemini(t, { text: "Nothing current applies.", usageMetadata: USAGE, candidates: [{}] });
  const draftId = uniq("nosearch");
  await fetchWebContext("Boiling point", draftId);
  assert.equal(financialLedger.getTransactionsByDraft(draftId).filter((r) => r.modelOrAction === "google_search_grounding").length, 0);
});
