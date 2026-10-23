import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Router } from "express";
import { DraftsDB } from "../pipeline/db";
import { db } from "../core/sqlite";
import { createDraftsRoutes } from "../server/routes/drafts";
import { createRenderRoutes } from "../server/routes/render";
import { ResearcherAgent } from "../agents/researcher";
import { TECHNO_MAGIC_DOCX } from "../test/fixtures";
import { serve, post, stub, SCRIPT, PACK } from "./routeHarness";

const UNSUPPORTED = "It gives you 100% coverage and prevents production crashes.";

/**
 * The model at the network edge: the grounding check is the only Gemini call
 * left once the researcher and writer are stubbed. It flags exactly the
 * narration lines carrying a claim the pack does not hold.
 */
function fakeChecker(t: TestContext): { calls: number } {
  const seen = { calls: 0 };
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // The test's own requests to the local server go through untouched.
    if (!String(input instanceof Request ? input.url : input).includes("generativelanguage.googleapis.com")) return real(input, init);
    seen.calls++;
    const text: string = JSON.parse(String(init?.body ?? "{}")).contents?.[0]?.parts?.[0]?.text ?? "";
    const unsupported = [...text.matchAll(/^variantId=(\S+) sceneId=(\S+): (.*)$/gm)]
      .filter((m) => m[3].includes("100% coverage"))
      .map((m) => ({ variantId: m[1], sceneId: m[2], sentence: m[3], why: "not in the source" }));
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ unsupported }) }] } }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return seen;
}

function scriptWith(extra?: string) {
  const s = structuredClone(SCRIPT) as any;
  if (extra) s.scenes[1].audio.text += ` ${extra}`;
  return s;
}

async function app(t: TestContext, dbx: DraftsDB, outputBase: string, script: unknown) {
  const router = Router();
  router.use(createDraftsRoutes({
    draftsDb: dbx, outputBase,
    scriptwriter: { generateVariants: async () => ({ topic: "Boiling point", variants: { v1: structuredClone(script) } }) } as any,
  }));
  router.use(createRenderRoutes({
    draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any, scriptwriter: {} as any,
  }));
  const served = await serve(router);
  t.after(served.close);
  return served.url;
}

const ROUTES: Array<[string, (url: string) => Promise<Response>]> = [
  ["/jobs/research", (url) => post(`${url}/jobs/research`, { sourceText: "Water boils at 100 C at sea level, and lower at altitude." })],
  ["/jobs/upload-research", (url) => {
    const form = new FormData();
    form.append("file", new Blob([fs.readFileSync(TECHNO_MAGIC_DOCX)]), "source.docx");
    return fetch(`${url}/jobs/upload-research`, { method: "POST", body: form });
  }],
];

test("a new draft is grounded only if its scripts pass the check", async (t) => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  t.after(() => { if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey; });
  stub(t, ResearcherAgent.prototype, "run", (async () => ({ status: "ok", pack: PACK, webContext: null })) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-newground-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));

  for (const [name, call] of ROUTES) {
    await t.test(`${name}: one unsupported claim leaves the draft ungrounded and blocked`, async (t) => {
      const checker = fakeChecker(t);
      const url = await app(t, dbx, outputBase, scriptWith(UNSUPPORTED));
      const res = await call(url);
      assert.equal(res.status, 200, await res.clone().text());
      const body = await res.json();
      const id: string = body.draft?.id ?? body.id;
      assert.equal(checker.calls, 1, "the new scripts must be checked");

      const draft = dbx.getDraft(id)!;
      assert.equal(draft.grounded, false);
      assert.equal(draft.groundingUnsupported?.length, 1);
      assert.match(draft.groundingUnsupported![0].sentence, /100% coverage/);
      // The check is a paid call, booked under this draft.
      const rows = (db.prepare("SELECT COUNT(*) AS n FROM financial_ledger WHERE draftId = ? AND action = 'grounding_recheck'").get(id) as { n: number }).n;
      assert.ok(rows > 0, "the grounding check was not booked under the draft");

      dbx.updateDraft(id, { renderStatus: "ready_to_render" });
      fs.mkdirSync(path.join(outputBase, id), { recursive: true });
      fs.writeFileSync(path.join(outputBase, id, "final_render.mp4"), "not really a video");
      assert.equal((await post(`${url}/jobs/render-video`, { draftId: id })).status, 409);
      assert.equal((await post(`${url}/jobs/export/${id}`, { destination: "tiktok" })).status, 409);
    });

    await t.test(`${name}: a fully supported script is grounded`, async (t) => {
      fakeChecker(t);
      const url = await app(t, dbx, outputBase, scriptWith());
      const body = await (await call(url)).json();
      const draft = dbx.getDraft(body.draft?.id ?? body.id)!;
      assert.equal(draft.grounded, true);
      assert.deepEqual(draft.groundingUnsupported, []);
    });
  }
});
