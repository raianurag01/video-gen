import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Router } from "express";
import { DraftsDB } from "../pipeline/db";
import { createDraftsRoutes } from "../server/routes/drafts";
import { createRenderRoutes } from "../server/routes/render";
import { createChapterPackageRoutes } from "../server/routes/chapterPackage";
import { ResearcherAgent } from "../agents/researcher";
import { PublisherAgent } from "../agents/publisher";
import * as groundingCheck from "../pipeline/groundingCheck";
import { serve, post, stub, seedDraft, SCRIPT } from "./routeHarness";

// Every route that turns a draft into a video, a deliverable or a listing.
// External APIs are stubbed; the routes, the gate and the database are real.

const NOT_GROUNDED = /not grounded/i;

async function app(t: TestContext, dbx: DraftsDB, outputBase: string, scriptwriter: object = {}) {
  const router = Router();
  router.use(createDraftsRoutes({ draftsDb: dbx, outputBase, scriptwriter: scriptwriter as any }));
  router.use(createRenderRoutes({
    draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any, scriptwriter: scriptwriter as any,
  }));
  router.use(createChapterPackageRoutes({ draftsDb: dbx, outputBase }));
  const served = await serve(router);
  t.after(served.close);
  return served.url;
}

/** A draft that has a finished render on disk, so only the gate stands between it and every route. */
function seedRendered(dbx: DraftsDB, outputBase: string, fields: Record<string, unknown>): string {
  const id = seedDraft(dbx, { renderStatus: "ready_to_render", ...fields });
  fs.mkdirSync(path.join(outputBase, id), { recursive: true });
  fs.writeFileSync(path.join(outputBase, id, "final_render.mp4"), "not really a video");
  return id;
}

/** Status and error of each gated route for this draft. */
async function hitAll(url: string, id: string) {
  // One at a time: render-video marks the draft "rendering", which the others read.
  const calls: Array<[string, () => Promise<Response>]> = [
    ["render-video", () => post(`${url}/jobs/render-video`, { draftId: id })],
    ["render-timeline", () => post(`${url}/jobs/render-timeline`, { draftId: id })],
    ["export", () => post(`${url}/jobs/export/${id}`, {})],
    ["publish-draft", () => post(`${url}/jobs/publish-draft`, { draftId: id, variantId: "v1" })],
    ["patch-timeline", () => post(`${url}/jobs/patch-timeline`, { draftId: id, chatCommand: "shorter" })],
    ["chapter-package", () => post(`${url}/jobs/chapter-package`, { draftId: id })],
  ];
  const out: Record<string, { status: number; error: string }> = {};
  for (const [name, call] of calls) {
    const res = await call();
    const body = await res.json().catch(() => ({}));
    out[name] = { status: res.status, error: String(body.error ?? "") };
  }
  return out;
}

function assertAllRefused(results: Awaited<ReturnType<typeof hitAll>>) {
  for (const [name, r] of Object.entries(results)) {
    assert.ok(r.status >= 400 && r.status < 500, `${name} should refuse with a 4xx, got ${r.status}`);
    assert.match(r.error, NOT_GROUNDED, `${name} should say the draft is not grounded, said "${r.error}"`);
  }
}

test("an ungrounded draft is refused by render, export, publish, patch and the chapter package", async (t) => {
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-gate-"));
  const url = await app(t, dbx, outputBase);
  assertAllRefused(await hitAll(url, seedRendered(dbx, outputBase, { grounded: false })));
});

test("a draft written without verified research is saved ungrounded and refused", async (t) => {
  // Research fails verification, so draft-script falls back to the raw text (drafts.ts researchThenGenerate).
  stub(t, ResearcherAgent.prototype, "run", async () => ({ status: "failed", error: "verification failed" }) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-gate-"));
  const url = await app(t, dbx, outputBase, {
    generateVariants: async () => ({ topic: "Boiling point", variants: { v1: structuredClone(SCRIPT) } }),
  });

  const res = await post(`${url}/jobs/draft-script`, { researchText: "Water boils at 100 C at sea level." });
  assert.equal(res.status, 200);
  const { id } = await res.json();
  assert.equal(dbx.getDraft(id)!.grounded, false);

  dbx.updateDraft(id, { renderStatus: "ready_to_render" });
  const render = await post(`${url}/jobs/render-video`, { draftId: id });
  assert.equal(render.status, 409);
  const publish = await post(`${url}/jobs/publish-draft`, { draftId: id, variantId: "v1" });
  assert.equal(publish.status, 409);
});

test("an edited draft is refused until it is re-checked", async (t) => {
  stub(t, PublisherAgent.prototype, "generateMetadata", async () => ({ title: "t", description: "d", tags: [] }) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-gate-"));
  const url = await app(t, dbx, outputBase, { reviseScript: async () => structuredClone(SCRIPT) });
  const id = seedRendered(dbx, outputBase, { grounded: true });

  await post(`${url}/jobs/revise-script`, { draftId: id, feedbackText: "warmer", activeTab: "v1" });
  assertAllRefused(await hitAll(url, id));

  stub(t, groundingCheck, "checkScriptsAgainstPack", async () => ({ ok: true, unsupported: [] }));
  assert.equal((await post(`${url}/jobs/recheck-grounding`, { draftId: id })).status, 200);
  assert.equal((await post(`${url}/jobs/publish-draft`, { draftId: id, variantId: "v1" })).status, 200);
});

test("a grounded draft passes the gate on every route", async (t) => {
  stub(t, PublisherAgent.prototype, "generateMetadata", async () => ({ title: "t", description: "d", tags: [] }) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-gate-"));
  const url = await app(t, dbx, outputBase);

  // Each route goes on to fail for its own reasons (no real render, no real
  // scriptwriter); what matters is that none of them stops at the gate.
  const results = await hitAll(url, seedRendered(dbx, outputBase, { grounded: true }));
  for (const [name, r] of Object.entries(results)) {
    assert.doesNotMatch(r.error, NOT_GROUNDED, `${name} refused a grounded draft`);
  }
  assert.equal(results["render-video"].status, 202);
  assert.equal(results["publish-draft"].status, 200);
});
