import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DraftsDB } from "../pipeline/db";
import { createDraftsRoutes } from "../server/routes/drafts";
import { createRenderRoutes } from "../server/routes/render";
import * as elevenlabs from "../core/elevenlabs";
import * as groundingCheck from "../pipeline/groundingCheck";
import { serve, post, stub, seedDraft, SCRIPT } from "./routeHarness";

const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-edits-"));

function revisedScript() {
  const s = structuredClone(SCRIPT);
  s.scenes[0].audio.text = "Water always boils at exactly one hundred degrees, everywhere.";
  return s;
}

test("revise-script clears grounded and says why; a passing re-check restores it", async (t) => {
  const dbx = new DraftsDB();
  const id = seedDraft(dbx);
  const app = await serve(createDraftsRoutes({
    draftsDb: dbx, outputBase,
    scriptwriter: { reviseScript: async () => revisedScript() } as any,
  }));
  t.after(app.close);

  const res = await post(`${app.url}/jobs/revise-script`, { draftId: id, feedbackText: "punchier", activeTab: "v1" });
  assert.equal(res.status, 200);
  const edited = dbx.getDraft(id)!;
  assert.equal(edited.grounded, false);
  assert.match(edited.groundingNote ?? "", /revised by AI \("punchier"\).*not yet re-checked/);

  // A failing re-check keeps it ungrounded and reports the sentence.
  const unsupported = [{ variantId: "v1", sceneId: "1", sentence: "Water always boils…", why: "overstates c1" }];
  stub(t, groundingCheck, "checkScriptsAgainstPack", async () => ({ ok: false, unsupported }));
  const failed = await (await post(`${app.url}/jobs/recheck-grounding`, { draftId: id })).json();
  assert.equal(failed.grounded, false);
  assert.deepEqual(failed.unsupported, unsupported);
  assert.equal(dbx.getDraft(id)!.grounded, false);

  stub(t, groundingCheck, "checkScriptsAgainstPack", async () => ({ ok: true, unsupported: [] }));
  const passed = await (await post(`${app.url}/jobs/recheck-grounding`, { draftId: id })).json();
  assert.equal(passed.grounded, true);
  const rechecked = dbx.getDraft(id)!;
  assert.equal(rechecked.grounded, true);
  assert.match(rechecked.groundingNote ?? "", /Re-checked against the sources/);
});

test("re-check refuses a draft with no research to check against", async (t) => {
  const dbx = new DraftsDB();
  const id = seedDraft(dbx, { researchPack: null, grounded: false });
  const app = await serve(createDraftsRoutes({ draftsDb: dbx, outputBase, scriptwriter: {} as any }));
  t.after(app.close);
  assert.equal((await post(`${app.url}/jobs/recheck-grounding`, { draftId: id })).status, 409);
  assert.equal(dbx.getDraft(id)!.grounded, false);
});

async function patchApp(t: import("node:test").TestContext, dbx: DraftsDB) {
  const app = await serve(createRenderRoutes({
    draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any,
    scriptwriter: { interpretTimelinePatch: async () => ({ targetSceneId: 1, updatedScript: revisedScript() }) } as any,
  }));
  t.after(app.close);
  return app;
}

test("a TTS failure after a patch restores the old script and marks the voice failed", async (t) => {
  stub(t, groundingCheck, "checkScriptsAgainstPack", async () => ({ ok: true, unsupported: [] }));
  stub(t, elevenlabs, "getElevenLabsClient", () => ({
    textToSpeech: { convertWithTimestamps: async () => { throw new Error("ElevenLabs 401: quota exceeded"); } },
  }) as any);
  const dbx = new DraftsDB();
  const id = seedDraft(dbx, { audioStatus: "ready" });
  const app = await patchApp(t, dbx);

  const res = await post(`${app.url}/jobs/patch-timeline`, { draftId: id, chatCommand: "make it stronger" });
  assert.equal(res.status, 500);
  const after = dbx.getDraft(id)!;
  assert.deepEqual(after.variants.v1, SCRIPT, "the script before the patch is restored");
  assert.equal(after.audioStatus, "failed");
  assert.match(after.audioError ?? "", /quota exceeded/);
  assert.equal(after.grounded, true, "the restored script is the checked one");
});

test("a patch whose wording fails the re-check is not applied and costs no TTS", async (t) => {
  stub(t, groundingCheck, "checkScriptsAgainstPack", async () => ({
    ok: false, unsupported: [{ variantId: "v1", sceneId: "1", sentence: "always", why: "overstates" }],
  }));
  let ttsCalls = 0;
  stub(t, elevenlabs, "getElevenLabsClient", () => { ttsCalls++; return {} as any; });
  const dbx = new DraftsDB();
  const id = seedDraft(dbx, { audioStatus: "ready" });
  const app = await patchApp(t, dbx);

  const res = await post(`${app.url}/jobs/patch-timeline`, { draftId: id, chatCommand: "make it stronger" });
  assert.equal(res.status, 409);
  const after = dbx.getDraft(id)!;
  assert.deepEqual(after.variants.v1, SCRIPT);
  assert.equal(after.audioStatus, "ready");
  assert.equal(after.grounded, true);
  assert.equal(ttsCalls, 0);
});
