import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DraftsDB } from "../pipeline/db";
import { createRenderRoutes } from "../server/routes/render";
import { createRenderPipeline } from "../services/renderPipeline";
import * as exporter from "../services/exporter";
import { DESTINATIONS } from "../pipeline/destinationSpec";
import { renderFlags, safeZoneFlags, type RenderQuality, type SceneLayoutReport } from "../pipeline/renderQuality";
import { serve, post, stub, seedDraft } from "./routeHarness";

const CANVAS = { width: 1080, height: 1920 };
// TikTok's bottom zone is the last 20% (from y = 1536); this caption ends at 1700.
const LOW_CAPTION: SceneLayoutReport = {
  sceneId: 2, canvas: CANVAS, captionBox: { left: 60, top: 1500, right: 900, bottom: 1700 },
  shrinkAttempts: 0, fontPx: 54, degraded: false, breaches: [], errors: [],
};
const QUALITY: RenderQuality = {
  recordedAt: new Date().toISOString(),
  scenes: [{ ...LOW_CAPTION, sceneId: 1, captionBox: { left: 60, top: 800, right: 900, bottom: 1000 } }, LOW_CAPTION],
  music: { status: "failed", bedBelowVoiceDb: null, detail: "no score was composed" },
};

const deps = (dbx: DraftsDB, outputBase: string) => ({
  draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any, scriptwriter: {} as any,
});

test("a degraded render is flagged in the pack and the response, and still exports", async (t) => {
  stub(t, exporter, "exportMaster", (async () => []) as any);
  stub(t, exporter, "exportForDestination", (async (_m: string, _o: string, destination: string) => ({ destination, file: "", sizeBytes: 0 })) as any);
  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-quality-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));
  const served = await serve(createRenderRoutes(deps(dbx, outputBase)));
  t.after(served.close);

  const id = seedDraft(dbx, {
    renderStatus: "done",
    renderQuality: QUALITY,
    disclosures: { tiktok: { aiLabel: "label", decidedAt: new Date().toISOString() } },
  });
  fs.mkdirSync(path.join(outputBase, id), { recursive: true });
  fs.writeFileSync(path.join(outputBase, id, "final_render.mp4"), "not really a video");

  const res = await post(`${served.url}/jobs/export/${id}`, { destination: "tiktok" });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  const zone = body.qualityFlags.filter((f: any) => f.kind === "caption_outside_safe_zone");
  assert.deepEqual(zone.map((f: any) => [f.sceneId, f.edge, f.overflowPx]), [[2, "bottom", 164]]);
  assert.ok(body.qualityFlags.some((f: any) => f.kind === "music"), "the failed music step is flagged");

  const md = fs.readFileSync(path.join(outputBase, id, "exports", "QUALITY.md"), "utf8");
  assert.match(md, /Scene 2: the caption reaches 164 px into TikTok's bottom UI zone/);
  assert.match(md, /Music failed: no score was composed/);
});

test("render flags", async (t) => {
  await t.test("a caption that never fitted names the scene, edge and overflow", () => {
    const flags = renderFlags({
      recordedAt: "", music: { status: "ok", bedBelowVoiceDb: 15 },
      scenes: [{ ...LOW_CAPTION, degraded: true, shrinkAttempts: 3, breaches: [{ edge: "bottom", overflowPx: 40.4 }, { edge: "right", overflowPx: 12 }] }],
    });
    assert.deepEqual(flags.map((f) => [f.kind, f.sceneId, f.edge, f.overflowPx]), [["layout_degraded", 2, "bottom", 40]]);
  });

  await t.test("a caption inside every edge of the zone raises nothing", () => {
    assert.deepEqual(safeZoneFlags([QUALITY.scenes[0]], DESTINATIONS.tiktok), []);
  });

  await t.test("a bed out of band is flagged with its level", () => {
    const [flag] = renderFlags({ recordedAt: "", scenes: [], music: { status: "out_of_band", bedBelowVoiceDb: 31.2 } });
    assert.match(flag.detail, /31.2 dB under the voice/);
  });
});

test("a render whose music step failed reports musicStatus failed", async (t) => {
  const prevKey = process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY = "test-key";
  t.after(() => { if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY; else process.env.ELEVENLABS_API_KEY = prevKey; });
  // ElevenLabs refuses the compose request.
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ detail: "quota exceeded" }), { status: 400, headers: { "content-type": "application/json" } })) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });

  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-music-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));
  const id = seedDraft(dbx, { musicBrief: `calm piano ${Date.now()}` });
  const { applyMusicMaster } = createRenderPipeline(deps(dbx, outputBase) as any);
  const music = await applyMusicMaster(id, path.join(outputBase, id, "final_render.mp4"), "typography");
  assert.equal(music.status, "failed");
});
