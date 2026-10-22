import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { FFMPEG } from "../core/ffmpeg";
import { DraftsDB } from "../pipeline/db";
import { DESTINATIONS } from "../pipeline/destinationSpec";
import { checkAgainstDestination, type MeasuredFile } from "../pipeline/exportSpec";
import { exportForDestination, DestinationMismatchError } from "../services/exporter";
import { createRenderRoutes } from "../server/routes/render";
import { serve, post, seedDraft } from "./routeHarness";

const hasFfmpeg = spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;

/** A vertical master with programme audio mastered to -14 LUFS, as the renderer does. */
function makeMaster(file: string, seconds: number, size = "1080x1920"): void {
  const r = spawnSync(FFMPEG, [
    "-y", "-f", "lavfi", "-i", `color=c=black:s=${size}:r=30:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    ...(size === "1080x1920" ? ["-af", "loudnorm=I=-14:TP=-1.5:LRA=11"] : []), "-ar", "48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
  ], { stdio: "pipe" });
  assert.equal(r.status, 0, r.stderr?.toString().slice(-400));
}

const GOOD: MeasuredFile = {
  durationSeconds: 45, width: 1080, height: 1920, fps: 30, sizeBytes: 20 * 1024 * 1024,
  videoCodec: "h264", audioCodec: "aac", integratedLufs: -14.3,
};

test("checkAgainstDestination names each failing field", async (t) => {
  const shorts = DESTINATIONS.youtube_shorts;
  await t.test("a file that fits passes", () => assert.deepEqual(checkAgainstDestination(GOOD, shorts), []));
  const cases: Array<[string, Partial<MeasuredFile>, string]> = [
    ["too long", { durationSeconds: 95 }, "duration"],
    ["landscape", { width: 1920, height: 1080 }, "aspect"],
    ["right shape, wrong size", { width: 720, height: 1280 }, "resolution"],
    ["over the size limit", { sizeBytes: DESTINATIONS.tiktok.maxFileBytes + 1 }, "size"],
    ["wrong framerate", { fps: 24 }, "fps"],
    ["wrong codec", { videoCodec: "vp9" }, "codec"],
    ["too quiet", { integratedLufs: -23 }, "loudness"],
  ];
  for (const [name, patch, field] of cases) {
    await t.test(name, () => {
      const dest = field === "size" ? DESTINATIONS.tiktok : shorts;
      assert.deepEqual(checkAgainstDestination({ ...GOOD, ...patch }, dest).map((m) => m.field), [field]);
    });
  }
  await t.test("a silent file is not held to a loudness target", () => {
    assert.deepEqual(checkAgainstDestination({ ...GOOD, audioCodec: null, integratedLufs: null }, shorts), []);
  });
});

test("exporting to a destination", { skip: !hasFfmpeg && "ffmpeg not installed" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-dest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const short = path.join(dir, "short.mp4");
  makeMaster(short, 6);

  await t.test("a short that fits is encoded, measured and kept", async () => {
    const out = path.join(dir, "ok");
    const file = await exportForDestination(short, out, "tiktok");
    assert.ok(fs.existsSync(file.file));
    assert.equal(file.measured.width, 1080);
    assert.equal(file.measured.height, 1920);
    assert.ok(Math.abs(file.measured.fps - 30) < 0.5);
    assert.ok(file.measured.integratedLufs !== null && Math.abs(file.measured.integratedLufs + 14) <= 2,
      `loudness ${file.measured.integratedLufs}`);
  });

  await t.test("a vertical master is refused for long-form, on aspect, before any encode", async () => {
    const out = path.join(dir, "long");
    await assert.rejects(exportForDestination(short, out, "youtube_long"), (err: unknown) => {
      assert.ok(err instanceof DestinationMismatchError);
      assert.ok(err.mismatches.some((m) => m.field === "aspect"), err.message);
      return true;
    });
    assert.equal(fs.existsSync(out), false);
  });

  await t.test("the route refuses a too-long short for YouTube Shorts and names the field", async (t) => {
    const dbx = new DraftsDB();
    const outputBase = path.join(dir, "out");
    const id = seedDraft(dbx, {
      renderStatus: "ready_to_render",
      disclosures: { youtube_shorts: { aiLabel: "label", decidedAt: new Date().toISOString() } },
    });
    fs.mkdirSync(path.join(outputBase, id), { recursive: true });
    // Small and silent: the refusal is on length, which needs no full-size encode.
    makeMaster(path.join(outputBase, id, "final_render.mp4"), 95, "108x192");

    const served = await serve(createRenderRoutes({
      draftsDb: dbx, outputBase, mock: true, styleDirector: {} as any, assetMatcher: {} as any, scriptwriter: {} as any,
    }));
    t.after(served.close);
    const res = await post(`${served.url}/jobs/export/${id}`, { destination: "youtube_shorts" });
    assert.equal(res.status, 422);
    const { error } = await res.json();
    assert.match(error, /YouTube Shorts/);
    assert.match(error, /duration is 9\d\.\d+s, needs 5-90s/);
    assert.equal(fs.existsSync(path.join(outputBase, id, "exports", "youtube_shorts.mp4")), false);
  });
});
