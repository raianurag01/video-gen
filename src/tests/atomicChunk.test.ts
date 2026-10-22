import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { FFMPEG, chunkPartPath, spawnFfmpeg, writeChunkAtomically } from "../core/ffmpeg";
import { partitionPlan, type RenderUnit } from "../pipeline/timelineCompiler";

const hasFfmpeg = spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;

// -re paces the encode in real time, so it is still running when we cut it.
const slowEncode = (out: string) => [
  "-y", "-re", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30",
  "-t", "20", "-c:v", "libx264", "-preset", "ultrafast", out,
];
const quickEncode = (out: string) => [
  "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30",
  "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", out,
];

async function untilGrown(file: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${file} never started`);
}

function unitAt(chunkPath: string): RenderUnit {
  return { chunkPath, cacheKey: path.basename(chunkPath) } as unknown as RenderUnit;
}

test("chunk writes are atomic", { skip: !hasFfmpeg && "ffmpeg not installed" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await t.test("a cancelled encode leaves no chunk, and the next render re-encodes it", async () => {
    const out = path.join(dir, "cancelled.mp4");
    const ac = new AbortController();
    const run = writeChunkAtomically(out, (part) => spawnFfmpeg(slowEncode(part), ac.signal));
    await untilGrown(chunkPartPath(out));
    ac.abort();
    await assert.rejects(run);

    assert.equal(fs.existsSync(out), false, "a partial chunk reached the cache path");
    assert.equal(fs.existsSync(chunkPartPath(out)), false, "scratch file left behind");
    assert.equal(partitionPlan([unitAt(out)], (p) => fs.existsSync(p)).toRender.length, 1);

    await writeChunkAtomically(out, (part) => spawnFfmpeg(quickEncode(part), undefined));
    assert.ok(fs.statSync(out).size > 0);
    assert.equal(partitionPlan([unitAt(out)], (p) => fs.existsSync(p)).cached.length, 1);
  });

  await t.test("an ffmpeg killed by a signal is a failure, not a finished chunk", { skip: process.platform === "win32" && "needs POSIX signals" }, async () => {
    const out = path.join(dir, "killed.mp4");
    const part = chunkPartPath(out);
    const run = writeChunkAtomically(out, (p) => spawnFfmpeg(slowEncode(p), undefined));
    await untilGrown(part);
    spawnSync("pkill", ["-KILL", "-f", part]);
    await assert.rejects(run, /killed by SIGKILL/);
    assert.equal(fs.existsSync(out), false);
  });
});
