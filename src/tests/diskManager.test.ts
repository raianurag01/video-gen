import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import { evictOldOutputs, hasFinishedArtifacts } from "../pipeline/diskManager";

/**
 * Sets a directory's mtime to `daysAgo` days in the past, so the eviction
 * sweep sees it as old enough to consider.
 */
function ageDirByDays(dirPath: string, daysAgo: number): void {
  const then = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  fs.utimesSync(dirPath, then, then);
}

test("disk eviction — finished artifact protection", async (t) => {
  await t.test("a finished draft older than retention survives the sweep", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const draftDir = path.join(base, "draft-finished");
    fs.mkdirSync(draftDir);
    fs.writeFileSync(path.join(draftDir, "final_render.mp4"), "fake-video");
    ageDirByDays(draftDir, 10);

    const evicted = evictOldOutputs(base, () => false, 7);
    assert.equal(evicted, 0, "finished draft should not be evicted");
    assert.ok(fs.existsSync(draftDir), "finished draft directory should still exist");

    fs.rmSync(base, { recursive: true, force: true });
  });

  await t.test("a scratch-only folder older than retention is evicted", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const scratchDir = path.join(base, "draft-scratch");
    fs.mkdirSync(scratchDir);
    fs.mkdirSync(path.join(scratchDir, "frames"));
    fs.writeFileSync(path.join(scratchDir, "chunk_001.ts"), "data");
    ageDirByDays(scratchDir, 10);

    const evicted = evictOldOutputs(base, () => false, 7);
    assert.equal(evicted, 1, "scratch-only folder should be evicted");
    assert.ok(!fs.existsSync(scratchDir), "scratch-only directory should be removed");

    fs.rmSync(base, { recursive: true, force: true });
  });

  await t.test("a directory with captions survives", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const captionDir = path.join(base, "draft-captions");
    fs.mkdirSync(captionDir);
    fs.writeFileSync(path.join(captionDir, "captions.vtt"), "WEBVTT\n\n00:00.000 --> 00:01.000\nHello");
    ageDirByDays(captionDir, 10);

    const evicted = evictOldOutputs(base, () => false, 7);
    assert.equal(evicted, 0, "captioned draft should not be evicted");
    assert.ok(fs.existsSync(captionDir), "captioned draft directory should still exist");

    fs.rmSync(base, { recursive: true, force: true });
  });

  await t.test("an active directory always survives regardless of age", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const activeDir = path.join(base, "draft-active");
    fs.mkdirSync(activeDir);
    fs.writeFileSync(path.join(activeDir, "chunk_001.ts"), "data");
    ageDirByDays(activeDir, 10);

    const evicted = evictOldOutputs(base, (id) => id === "draft-active", 7);
    assert.equal(evicted, 0, "active directory should not be evicted");
    assert.ok(fs.existsSync(activeDir), "active directory should still exist");

    fs.rmSync(base, { recursive: true, force: true });
  });

  await t.test("a directory with an export/ subdirectory survives", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const exportDir = path.join(base, "draft-exported");
    fs.mkdirSync(exportDir);
    fs.mkdirSync(path.join(exportDir, "export"));
    fs.writeFileSync(path.join(exportDir, "export", "package.zip"), "data");
    ageDirByDays(exportDir, 10);

    const evicted = evictOldOutputs(base, () => false, 7);
    assert.equal(evicted, 0, "exported draft should not be evicted");
    assert.ok(fs.existsSync(exportDir), "exported draft directory should still exist");

    fs.rmSync(base, { recursive: true, force: true });
  });
});

test("hasFinishedArtifacts", async (t) => {
  await t.test("detects final_render.mp4", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-finished-"));
    fs.writeFileSync(path.join(dir, "final_render.mp4"), "data");
    assert.ok(hasFinishedArtifacts(dir));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t.test("detects captions.srt", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-finished-"));
    fs.writeFileSync(path.join(dir, "captions.srt"), "data");
    assert.ok(hasFinishedArtifacts(dir));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t.test("detects export/ subdirectory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-finished-"));
    fs.mkdirSync(path.join(dir, "export"));
    assert.ok(hasFinishedArtifacts(dir));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t.test("returns false for scratch-only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-finished-"));
    fs.writeFileSync(path.join(dir, "chunk_001.ts"), "data");
    fs.mkdirSync(path.join(dir, "frames"));
    assert.ok(!hasFinishedArtifacts(dir));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test("disk eviction — paid voiceovers of unrendered drafts", async (t) => {
  await t.test("a voiced, unrendered draft older than retention keeps its voiceover; scratch is pruned", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const draftDir = path.join(base, "draft-voiced");
    fs.mkdirSync(path.join(draftDir, "voiceover_scenes"), { recursive: true });
    fs.writeFileSync(path.join(draftDir, "voiceover_scenes", "scene_0.mp3"), "paid-audio");
    fs.mkdirSync(path.join(draftDir, "chunks"));
    fs.writeFileSync(path.join(draftDir, "chunks", "chunk_000.mp4"), "scratch");
    fs.mkdirSync(path.join(draftDir, "frames"));
    ageDirByDays(draftDir, 10);

    const evicted = evictOldOutputs(base, () => false, 7);
    assert.equal(evicted, 0, "voiced draft should not be evicted");
    assert.ok(fs.existsSync(path.join(draftDir, "voiceover_scenes", "scene_0.mp3")), "paid voiceover should survive");
    assert.ok(!fs.existsSync(path.join(draftDir, "chunks")), "chunks/ scratch should be pruned");
    assert.ok(!fs.existsSync(path.join(draftDir, "frames")), "frames/ scratch should be pruned");

    fs.rmSync(base, { recursive: true, force: true });
  });

  await t.test("a draft whose audio is ready survives even without voiceover_scenes/", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vg-evict-"));
    const draftDir = path.join(base, "draft-ready");
    fs.mkdirSync(draftDir);
    fs.writeFileSync(path.join(draftDir, "voiceover.mp3"), "paid-audio");
    ageDirByDays(draftDir, 10);

    const evicted = evictOldOutputs(base, () => false, 7, (id) => id === "draft-ready");
    assert.equal(evicted, 0);
    assert.ok(fs.existsSync(path.join(draftDir, "voiceover.mp3")));

    fs.rmSync(base, { recursive: true, force: true });
  });
});
