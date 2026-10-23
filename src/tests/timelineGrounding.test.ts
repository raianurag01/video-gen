import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Router } from "express";
import { DraftsDB } from "../pipeline/db";
import { TimelineSchema } from "../pipeline/timeline";
import { createDraftsRoutes } from "../server/routes/drafts";
import { createRenderRoutes } from "../server/routes/render";
import { createTimelineRoutes } from "../server/routes/timeline";
import * as groundingCheck from "../pipeline/groundingCheck";
import { serve, post, stub, seedDraft } from "./routeHarness";

async function app(t: TestContext, dbx: DraftsDB, outputBase: string) {
  const router = Router();
  router.use(createDraftsRoutes({ draftsDb: dbx, outputBase, scriptwriter: {} as any }));
  router.use(createRenderRoutes({
    draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any, scriptwriter: {} as any,
  }));
  router.use("/timeline", createTimelineRoutes({ draftsDb: dbx, outputBase }));
  const served = await serve(router);
  t.after(served.close);
  return served.url;
}

const TIMELINE = TimelineSchema.parse({
  segments: [
    { id: "still", kind: "image", srcPath: "C:/photos/kettle.jpg", durationSeconds: 3, caption: { text: "Water boils at 100 °C." } },
    { id: "scene1", kind: "generated", sceneId: 1, stage: "kinetic", durationSeconds: 4 },
  ],
  effects: [],
});

test("timeline edits and grounding", async (t) => {
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-tlg-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));
  const url = await app(t, dbx, outputBase);

  await t.test("a timing change that says the same things keeps the draft grounded", async () => {
    const id = seedDraft(dbx, { timeline: structuredClone(TIMELINE) });
    const res = await post(`${url}/timeline/${id}/ops`, { ops: [{ op: "setAudioOffset", segmentId: "scene1", audioOffset: 0.2 }] });
    assert.equal(res.status, 200, await res.text());
    assert.equal(dbx.getDraft(id)!.grounded, true);
  });

  await t.test("an edit to on-screen text blocks render-timeline until a re-check passes", async () => {
    const id = seedDraft(dbx, { timeline: structuredClone(TIMELINE) });
    const res = await post(`${url}/timeline/${id}/ops`, { ops: [{ op: "delete", segmentId: "still" }, { op: "insert", after: null,
      segment: { kind: "image", srcPath: "C:/photos/kettle.jpg", durationSeconds: 3, caption: { text: "Water boils at 90 °C." } } }] });
    assert.equal(res.status, 200, await res.text());
    assert.equal(dbx.getDraft(id)!.grounded, false);
    assert.equal((await post(`${url}/jobs/render-timeline`, { draftId: id })).status, 409);

    let checked: Record<string, any> = {};
    stub(t, groundingCheck, "checkScriptsAgainstPack", async (_pack: unknown, scripts: Record<string, any>) => {
      checked = scripts;
      return { ok: true, unsupported: [] };
    });
    assert.equal((await post(`${url}/jobs/recheck-grounding`, { draftId: id })).status, 200);
    assert.deepEqual(checked.on_screen_text.scenes.map((s: any) => s.audio.text), ["Water boils at 90 °C."],
      "the re-check must see the edited caption, not just the script");
    assert.notEqual((await post(`${url}/jobs/render-timeline`, { draftId: id })).status, 409);
  });

  await t.test("reordering narration clears grounded", async () => {
    const id = seedDraft(dbx, { timeline: structuredClone(TIMELINE) });
    await post(`${url}/timeline/${id}/ops`, { ops: [{ op: "reorder", segmentId: "scene1", toIndex: 0 }] });
    assert.equal(dbx.getDraft(id)!.grounded, false);
  });
});
