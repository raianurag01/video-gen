import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { db } from "../core/sqlite";
import * as gemini from "../core/gemini";
import { FFMPEG } from "../core/ffmpeg";
import { withSpendScope } from "../core/spendScope";
import { sampleTimes, MAX_REFRAME_SAMPLES } from "../pipeline/reframe";
import { geminiVisionDetector } from "../services/reframe";
import { mediaSpendId } from "../server/routes/media";
import { stub } from "./routeHarness";

const hasFfmpeg = spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;

test("a reframe job's frame count is bounded by its budget, not its input", () => {
  const twoHours = 2 * 60 * 60;
  const times = sampleTimes(twoHours, 0.5);
  assert.ok(times.length <= MAX_REFRAME_SAMPLES, `${times.length} frames`);
  assert.ok(times.length >= MAX_REFRAME_SAMPLES - 1, "the budget should still be used");
  assert.equal(times[0], 0);
  // Evenly spread across the whole talk, not the first five minutes of it.
  assert.ok(times[times.length - 1] > twoHours - 30);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  assert.ok(Math.max(...gaps) - Math.min(...gaps) < 0.01);
  // A short clip keeps the interval it asked for.
  assert.equal(sampleTimes(10, 0.5).length, 20);
});

test("vision reframe refuses a job the cap cannot afford before sampling a frame", async () => {
  const id = `media:cap-${Date.now()}`;
  await assert.rejects(
    withSpendScope({ id, maxUsd: 0.0001 }, () =>
      geminiVisionDetector().detect("does-not-exist.mp4", sampleTimes(600, 1), 1920, 1080)),
    /BUDGET_CAP_EXCEEDED/
  );
});

test("vision reframe books every paid call under the media job's id", { skip: !hasFfmpeg && "ffmpeg not installed" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-reframe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, "talk.mp4");
  spawnSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10", "-t", "2", "-pix_fmt", "yuv420p", src], { stdio: "ignore" });

  let calls = 0;
  stub(t, gemini, "getGeminiClient", (() => ({
    models: {
      generateContent: async () => {
        calls++;
        return { text: '{"frames":[]}', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 } };
      },
    },
  })) as any);

  const id = mediaSpendId(`asset-${Date.now()}`);
  await withSpendScope({ id }, () => geminiVisionDetector(2).detect(src, sampleTimes(2, 0.5), 320, 240));
  assert.equal(calls, 2);
  const rows = db.prepare("SELECT draftId FROM financial_ledger WHERE action = 'reframe_subject' AND draftId = ?").all(id);
  assert.equal(rows.length, calls * 2, "one input and one output row per call, each carrying the job id");
});
