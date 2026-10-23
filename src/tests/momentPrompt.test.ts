import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { MomentExtractorAgent, selectionBrief } from "../agents/momentExtractor";
import type { Transcript } from "../pipeline/transcript";

// Two 40-second passages on different subjects, one word every half second.
function passage(start: number, words: string[]): Transcript["words"] {
  return Array.from({ length: 80 }, (_, i) => ({
    text: words[i % words.length],
    start: start + i * 0.5,
    end: start + i * 0.5 + 0.45,
  }));
}
const PRICING = ["The", "pricing", "change", "doubles", "the", "entry", "plan", "price."];
const HIRING = ["We", "are", "hiring", "three", "engineers", "this", "spring", "quarter."];
const words = [...passage(0, PRICING), ...passage(40, HIRING)];
const TRANSCRIPT: Transcript = { text: words.map((w) => w.text).join(" "), words, durationSeconds: 80 };

/**
 * A stand-in for the model at the network edge. It reads the brief out of the
 * real request and returns the transcript lines that mention its subject (or
 * every passage when there is no brief), so what comes back depends on the
 * prompt actually reaching the call.
 */
function fakeModel(t: TestContext): { requests: string[] } {
  const requests: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const text: string = body.contents?.[0]?.parts?.[0]?.text ?? "";
    requests.push(text);
    const brief = /"""\n([\s\S]*?)\n"""/.exec(text)?.[1] ?? "";
    const lines = [...text.matchAll(/^\[(\d+\.\d)–(\d+\.\d)\] (.*)$/gm)].map((m) => ({ start: +m[1], end: +m[2], text: m[3] }));
    const subject = brief.toLowerCase().match(/pricing|hiring/)?.[0];
    const spans = subject
      ? [lines.filter((l) => l.text.toLowerCase().includes(subject))]
      : [lines.filter((l) => l.start < 40), lines.filter((l) => l.start >= 40)];
    const moments = spans.filter((s) => s.length).map((s) => ({
      title: s[0].text.slice(0, 20), reason: "on brief", score: 0.9, startSeconds: s[0].start, endSeconds: s[s.length - 1].end,
    }));
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ moments }) }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return { requests };
}

test("clip selection follows a free-text prompt", async (t) => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  t.after(() => { if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey; });

  await t.test("the prompt replaces the generic brief in the model call", async (t) => {
    const model = fakeModel(t);
    await new MomentExtractorAgent().extract(TRANSCRIPT, { prompt: "every time they explain the pricing change" });
    assert.equal(model.requests.length, 1);
    assert.ok(model.requests[0].includes("every time they explain the pricing change"));
    assert.ok(!model.requests[0].includes("compelling short video"));
  });

  await t.test("off-topic passages are excluded", async (t) => {
    fakeModel(t);
    const moments = await new MomentExtractorAgent().extract(TRANSCRIPT, { prompt: "the pricing change" });
    assert.ok(moments.length >= 1);
    for (const m of moments) assert.ok(m.endSeconds <= 40.5, `a clip reached into the hiring passage: ${m.startSeconds}-${m.endSeconds}`);
  });

  await t.test("with no prompt, the generic brief and both passages", async (t) => {
    const model = fakeModel(t);
    const moments = await new MomentExtractorAgent().extract(TRANSCRIPT);
    assert.ok(model.requests[0].includes("compelling short video"));
    assert.ok(moments.some((m) => m.startSeconds >= 39.5), "the hiring passage should be a candidate without a brief");
  });

  await t.test("the brief is bounded and stripped of control characters", () => {
    const brief = selectionBrief("pricing\u0000\u0007 " + "x".repeat(5000));
    assert.ok(!/[\u0000\u0007]/.test(brief));
    assert.ok(brief.length < 1300);
    assert.equal(selectionBrief("   "), selectionBrief());
  });
});
