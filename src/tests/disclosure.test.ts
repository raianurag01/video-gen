import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DraftsDB } from "../pipeline/db";
import { createRenderRoutes } from "../server/routes/render";
import * as exporter from "../services/exporter";
import { renderDisclosureChecklist } from "../pipeline/disclosure";
import { DISCLOSURE_RULES } from "../pipeline/disclosureRules";
import { DESTINATIONS } from "../pipeline/destinationSpec";
import { buildManifest } from "../pipeline/provenance";
import { serve, post, stub, seedDraft } from "./routeHarness";

async function app(t: TestContext, dbx: DraftsDB, outputBase: string) {
  const served = await serve(createRenderRoutes({
    draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any, scriptwriter: {} as any,
  }));
  t.after(served.close);
  return served.url;
}

function seedRendered(dbx: DraftsDB, outputBase: string, fields: Record<string, unknown> = {}): string {
  const id = seedDraft(dbx, { renderStatus: "ready_to_render", ...fields });
  fs.mkdirSync(path.join(outputBase, id), { recursive: true });
  fs.writeFileSync(path.join(outputBase, id, "final_render.mp4"), "not really a video");
  return id;
}

test("export needs a disclosure decision for its destination", async (t) => {
  // The transcode is not what is under test; the gate and the pack are.
  stub(t, exporter, "exportMaster", (async () => []) as any);
  stub(t, exporter, "exportForDestination", (async (_m: string, _o: string, destination: string) => ({ destination, file: "", sizeBytes: 0 })) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-disc-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));
  const url = await app(t, dbx, outputBase);
  const id = seedRendered(dbx, outputBase);

  await t.test("refused with no decision", async () => {
    const res = await post(`${url}/jobs/export/${id}`, { destination: "tiktok" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /disclosure decision/i);
  });

  await t.test("refused with no destination at all", async () => {
    assert.equal((await post(`${url}/jobs/export/${id}`, {})).status, 400);
  });

  await t.test("a decision for one destination does not open another", async () => {
    assert.equal((await post(`${url}/jobs/disclosure/${id}`, { destination: "tiktok", aiLabel: "label" })).status, 200);
    assert.equal((await post(`${url}/jobs/export/${id}`, { destination: "x" })).status, 409);
  });

  await t.test("'no label' needs a reason", async () => {
    assert.equal((await post(`${url}/jobs/disclosure/${id}`, { destination: "x", aiLabel: "none" })).status, 400);
  });

  await t.test("succeeds with one, and the package carries the checklist", async () => {
    const res = await post(`${url}/jobs/export/${id}`, { destination: "tiktok" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    assert.equal(body.destination, "tiktok");
    const md = fs.readFileSync(path.join(outputBase, id, "exports", "DISCLOSURE.md"), "utf8");
    assert.match(md, /## TikTok/);
    assert.match(md, /apply the AI \/ synthetic-content label/);
    assert.ok(md.includes(DISCLOSURE_RULES.tiktok.labelStep));
    assert.ok(md.includes(DISCLOSURE_RULES.tiktok.sourceUrl));
  });

  await t.test("an ungrounded draft is refused as ungrounded, decision or not", async () => {
    const ungrounded = seedRendered(dbx, outputBase, {
      grounded: false,
      disclosures: { tiktok: { aiLabel: "label", decidedAt: new Date().toISOString() } },
    });
    const res = await post(`${url}/jobs/export/${ungrounded}`, { destination: "tiktok" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /not grounded/i);
  });
});

test("the checklist", async (t) => {
  await t.test("every destination has a rule with a source", () => {
    for (const d of Object.values(DESTINATIONS)) {
      const rule = DISCLOSURE_RULES[d.policyRef];
      assert.ok(rule, `no disclosure rule for ${d.id}`);
      assert.match(rule.sourceUrl, /^https:\/\//);
      assert.match(rule.draftedOn, /^\d{4}-\d{2}-\d{2}$/);
    }
  });

  await t.test("an unchecked rule says so; a checked one gives its date", (t) => {
    const unchecked = renderDisclosureChecklist("Boiling", { youtube_long: { aiLabel: "none", reason: "no realistic people", decidedAt: "2026-10-22T00:00:00Z" } }, ["youtube_long"]);
    assert.match(unchecked, /no label, because no realistic people/);
    assert.match(unchecked, /Rule NOT yet checked \(drafted 2026-10-22\)/);

    const prev = DISCLOSURE_RULES.youtube.checkedOn;
    DISCLOSURE_RULES.youtube.checkedOn = "2026-11-01";
    t.after(() => { DISCLOSURE_RULES.youtube.checkedOn = prev; });
    const checked = renderDisclosureChecklist("Boiling", {}, ["youtube_long"]);
    assert.match(checked, /Rule checked on 2026-11-01, source https:\/\/support\.google\.com/);
    assert.match(checked, /NONE RECORDED/);
  });
});

test("the manifest records the voice and music plan and its terms date", (t) => {
  const prev = { tier: process.env.ELEVENLABS_PLAN_TIER, date: process.env.ELEVENLABS_TERMS_CHECKED_ON };
  t.after(() => {
    if (prev.tier === undefined) delete process.env.ELEVENLABS_PLAN_TIER; else process.env.ELEVENLABS_PLAN_TIER = prev.tier;
    if (prev.date === undefined) delete process.env.ELEVENLABS_TERMS_CHECKED_ON; else process.env.ELEVENLABS_TERMS_CHECKED_ON = prev.date;
  });
  delete process.env.ELEVENLABS_PLAN_TIER;
  delete process.env.ELEVENLABS_TERMS_CHECKED_ON;
  assert.deepEqual(buildManifest("d", "t", []).providerTerms.voice, { provider: "elevenlabs", planTier: null, termsCheckedOn: null });

  process.env.ELEVENLABS_PLAN_TIER = "Creator";
  process.env.ELEVENLABS_TERMS_CHECKED_ON = "2026-10-01";
  assert.deepEqual(buildManifest("d", "t", []).providerTerms.music, { provider: "elevenlabs", planTier: "Creator", termsCheckedOn: "2026-10-01" });
});
