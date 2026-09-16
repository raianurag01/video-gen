import { test } from "node:test";
import assert from "node:assert";
import fs from "fs";
import path from "path";

// ─────────────────────────────────────────────────────────────────────────────
// Every paid call must name the draft it is spending on.
//
// A source-level guard, not a runtime one, and that is deliberate: the failure
// it protects against is a NEW call site added without a draftId, which no
// runtime test of the existing paths could ever catch.
//
// The bug it locks out was real and measured on a live run. The draft id was
// minted AFTER research and scriptwriting had already run, so every Gemini call
// on a first upload recorded draftId=null. evaluateBudget() then read ₹7.28 for
// a draft whose true spend was several times that, and the per-draft cap could
// not trip no matter how much the draft cost.
// ─────────────────────────────────────────────────────────────────────────────

const SRC = path.resolve(__dirname, "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), "utf8");
}

/** Strips line comments so prose inside them cannot satisfy a source check. */
function stripComments(s: string): string {
  return s.replace(/\/\/[^\n]*/g, "");
}

test("spend attribution", async (t) => {
  await t.test("every callGemini site names a draft", () => {
    const callers = [
      "agents/researcher/index.ts",
      "agents/scriptWriter.ts",
      "agents/styleDirector.ts",
    ];
    const offenders: string[] = [];

    for (const rel of callers) {
      const chunks = read(rel).split(/callGemini[<(]/).slice(1);
      chunks.forEach((chunk, i) => {
        const head = chunk.split("\n").slice(0, 15).join("\n");
        if (!/draftId/.test(head)) offenders.push(`${rel} call #${i + 1}`);
      });
    }

    assert.deepEqual(offenders, [], `callGemini sites missing draftId: ${offenders.join(", ")}`);
  });

  await t.test("every financialLedger.record site names a draft", () => {
    const files = [
      "core/geminiRetry.ts",
      "server/routes/voice.ts",
      "services/imageGen.ts",
      "services/musicComposer.ts",
      "agents/researcher/webContext.ts",
      "services/renderPipeline.ts",
    ];
    const offenders: string[] = [];

    for (const rel of files) {
      const chunks = read(rel).split(/financialLedger\.record\(\{/).slice(1);
      chunks.forEach((chunk, i) => {
        const head = chunk.split("\n").slice(0, 10).join("\n");
        if (!/draftId/.test(head)) offenders.push(`${rel} record #${i + 1}`);
      });
    }

    assert.deepEqual(offenders, [], `ledger writes missing draftId: ${offenders.join(", ")}`);
  });

  await t.test("the draft id is minted before any paid work", () => {
    const src = read("server/routes/drafts.ts");
    assert.match(src, /function mintDraftId/, "mintDraftId helper is gone");

    // Only CALLS, not the declaration. Counting the declaration as a call site
    // was a bug in this test's first version — it failed against correct code.
    const calls = src
      .split(/researchThenGenerate\(/)
      .slice(0, -1)
      .map((before, i) => ({ before, after: src.split(/researchThenGenerate\(/)[i + 1] }))
      .filter(({ before }) => !/async function\s*$/.test(before))
      .map(({ after }) => after);

    assert.ok(calls.length >= 2, `expected >=2 call sites, found ${calls.length}`);
    for (const [i, c] of calls.entries()) {
      const args = c.split("\n").slice(0, 4).join("\n");
      assert.match(args, /newDraftId/, `researchThenGenerate call #${i + 1} is not passed a minted id`);
    }
  });

  await t.test("researchThenGenerate requires a draft id, not an optional one", () => {
    const src = read("server/routes/drafts.ts");
    const sig = src.slice(src.indexOf("async function researchThenGenerate"));
    // Slice to the RETURN TYPE, not the first ")". A ")" inside a comment in
    // the parameter list truncated this and failed against correct source.
    const params = stripComments(sig.slice(0, sig.indexOf("): Promise")));
    assert.match(
      params,
      /draftId: string,/,
      "draftId must be required — optional is how it silently became undefined"
    );
  });

  await t.test("a cache hit is never refused by the budget", () => {
    // Both image paths check their cache BEFORE the gate. Wrapping the whole
    // function — which generateSceneImage used to do — meant an exhausted
    // budget refused images already sitting on disk, which costs nothing.
    const src = read("services/imageGen.ts");
    for (const marker of ['const cacheFile = path.join(CACHE_DIR, `${hash}.png`)',
                          'const cacheFile = path.join(CACHE_DIR, `photo_${hash}.png`)']) {
      const at = src.indexOf(marker);
      assert.ok(at !== -1, `cache line missing: ${marker}`);
      const after = src.slice(at);
      const cacheReturn = after.indexOf("return cacheFile;");
      const gate = after.indexOf("spend(");
      assert.ok(
        cacheReturn !== -1 && gate !== -1 && cacheReturn < gate,
        "the cache check must come before the spend() gate"
      );
    }
  });

  await t.test("spend() still gates the expensive providers", () => {
    const gated: Array<[string, RegExp]> = [
      ["server/routes/voice.ts", /spend\("tts\.scene"/],
      ["server/routes/render.ts", /spend\("tts\.patch"/],
      ["services/renderPipeline.ts", /spend\("music\.compose"/],
      ["server/routes/timeline.ts", /spend\("vision\.critique"/],
      ["services/transcribe.ts", /spend\("transcribe"/],
      ["services/imageGen.ts", /spend\("image\.scene"/],
      ["services/imageGen.ts", /spend\("image\.lineArt"/],
      ["services/renderPipeline.ts", /spend\("heygen\.render"/],
      ["services/pexels.ts", /spend\("vision\.rankPhotos"/],
    ];
    for (const [rel, re] of gated) {
      assert.match(read(rel), re, `${rel} lost its spend() gate`);
    }
  });
});
