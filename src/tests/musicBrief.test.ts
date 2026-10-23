import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { StyleDirectorAgent } from "../agents/styleDirector";
import { infoTypeOf, musicBriefFor, videoFormatOf } from "../pipeline/musicBrief";

const script = (texts: string[], totalSeconds: number) => ({
  framework: "explainer",
  meta: { totalSeconds },
  scenes: texts.map((text, i) => ({ sceneId: i + 1, audio: { text } })),
}) as any;

const ROME = script(["The Roman empire lasted for centuries.", "Its fall reshaped the ancient world."], 600);
const RATES = script(["Interest rates set the price of money.", "When banks raise them, markets react."], 600);

/** The model, faked at the network edge: records each prompt and fails, so the fallback is what returns. */
function failingModel(t: TestContext): string[] {
  const prompts: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    prompts.push(JSON.parse(String(init?.body ?? "{}")).contents?.[0]?.parts?.[0]?.text ?? "");
    return new Response(JSON.stringify({ error: { code: 400, message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return prompts;
}

test("the music brief follows the subject and the format, not the style", async (t) => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  t.after(() => { if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey; });

  await t.test("two topics in the same style get different briefs", async (t) => {
    failingModel(t);
    const director = new StyleDirectorAgent();
    const rome = await director.buildMusicBrief("The fall of Rome", ROME, "whiteboard");
    const rates = await director.buildMusicBrief("How interest rates work", RATES, "whiteboard");
    assert.notEqual(rome, rates);
    assert.match(rome, /orchestral/);
    assert.match(rates, /electronic/);
  });

  await t.test("a long-form draft never says short-form", async (t) => {
    const prompts = failingModel(t);
    const brief = await new StyleDirectorAgent().buildMusicBrief("The fall of Rome", ROME, "typography", undefined, "long");
    assert.ok(prompts.length > 0, "the model should have been asked");
    for (const text of [...prompts, brief]) assert.doesNotMatch(text, /short-form/i);
    assert.match(prompts[0], /long-form/);
  });

  await t.test("a short says so, and paces like one", () => {
    const brief = musicBriefFor("How interest rates work", "", "short");
    assert.match(brief, /Under 90 seconds/);
    assert.doesNotMatch(musicBriefFor("How interest rates work", "", "long"), /Under 90 seconds/);
  });
});

test("information type and format", () => {
  assert.equal(infoTypeOf("The fall of Rome", "The empire lasted centuries"), "history");
  assert.equal(infoTypeOf("Why water boils", "temperature and energy"), "science");
  assert.equal(infoTypeOf("A day at the beach", "sand and sun"), "general");
  assert.equal(videoFormatOf(45, "youtube_long"), "long");
  assert.equal(videoFormatOf(400, "tiktok"), "short");
  assert.equal(videoFormatOf(400), "long");
  assert.equal(videoFormatOf(60), "short");
});
