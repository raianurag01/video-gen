import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Router } from "express";
import { DraftsDB } from "../pipeline/db";
import { createDraftsRoutes } from "../server/routes/drafts";
import { createVoiceRoutes } from "../server/routes/voice";
import { ResearcherAgent } from "../agents/researcher";
import { DESTINATIONS } from "../pipeline/destinationSpec";
import { serve, post, stub, SCRIPT } from "./routeHarness";

const lasting = (totalSeconds: number) => ({ ...structuredClone(SCRIPT), meta: { ...SCRIPT.meta, totalSeconds } });

async function app(t: TestContext, dbx: DraftsDB, outputBase: string, variants: Record<string, unknown>) {
  const router = Router();
  router.use(createDraftsRoutes({
    draftsDb: dbx, outputBase,
    scriptwriter: { generateVariants: async () => ({ topic: "Boiling point", variants: structuredClone(variants) }) } as any,
  }));
  router.use(createVoiceRoutes({ draftsDb: dbx, outputBase, voicePath: "", mock: true }));
  const served = await serve(router);
  t.after(served.close);
  return served.url;
}

test("short-form targets lie inside their max", () => {
  for (const id of ["youtube_shorts", "tiktok", "reels"] as const) {
    const { min, target, max } = DESTINATIONS[id].length;
    assert.ok(min <= target[0] && target[1] <= max, id);
  }
});

test("the length rule picks the active variant and gates voicing", async (t) => {
  // Research fails, so draft-script writes from the raw text; grounding is not under test here.
  stub(t, ResearcherAgent.prototype, "run", (async () => ({ status: "failed", error: "verification failed" })) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-length-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));
  const body = { researchText: "Water boils at 100 C at sea level.", platform: "youtube_shorts" };

  await t.test("fail, pass, pass makes the second one active", async (t) => {
    const url = await app(t, dbx, outputBase, { a: lasting(120), b: lasting(45), c: lasting(50) });
    const { id } = await (await post(`${url}/jobs/draft-script`, body)).json();
    const draft = dbx.getDraft(id)!;
    assert.equal(draft.activeVariantId, "b");
    assert.equal(draft.lengthBlocked, null);

    // The failing one cannot be voiced, and the refusal names one that can.
    const res = await post(`${url}/jobs/generate-voice`, { draftId: id, variantId: "a", voiceId: "v" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /voice 'b' or 'c' instead/);
    assert.equal((await post(`${url}/jobs/generate-voice`, { draftId: id, variantId: "b", voiceId: "v" })).status, 202);
  });

  await t.test("all three failing: stored as blocked, and voicing is refused", async (t) => {
    const url = await app(t, dbx, outputBase, { a: lasting(120), b: lasting(10), c: lasting(95) });
    const { id } = await (await post(`${url}/jobs/draft-script`, body)).json();
    const draft = dbx.getDraft(id)!;
    assert.match(draft.lengthBlocked ?? "", /No variant passes the length rule/);

    const res = await post(`${url}/jobs/generate-voice`, { draftId: id, variantId: draft.activeVariantId, voiceId: "v" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /No variant passes the length rule/);
  });
});
