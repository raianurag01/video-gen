import test from "node:test";
import assert from "node:assert/strict";
import { DESTINATIONS, DESTINATION_IDS } from "../pipeline/destinationSpec";
import { PLATFORM_SPECS, draftDestination } from "../pipeline/platformSpec";
import { checkSpend } from "../core/budgetGuard";
import { estimateVideoCost, TYPICAL_LONG, TYPICAL_SHORT, CURRENT_STACK } from "../core/costModel";
import { USD_TO_INR_RATE } from "../core/pricingCatalog";
import { DraftsDB } from "../pipeline/db";
import { seedDraft } from "./routeHarness";

const MB = 1024 * 1024;
const GB = 1024 * MB;

test("the destination table", async (t) => {
  // Pinned row by row: a change here changes what every export is validated
  // against, so it should be a deliberate edit to this test too.
  const pinned = Object.fromEntries(DESTINATION_IDS.map((id) => {
    const d = DESTINATIONS[id];
    return [id, [d.aspect, `${d.canvas.width}x${d.canvas.height}`, [d.length.min, ...d.length.target, d.length.max], d.maxFileBytes, d.fps,
      `${d.videoCodec}/${d.audioCodec}/${d.container}`, d.loudness.targetLufs, d.maxSpendUsd, d.metadataStyle, d.policyRef]];
  }));
  assert.deepEqual(pinned, {
    youtube_long:   ["16:9", "1920x1080", [60, 300, 600, 3600], 256 * GB, 30, "h264/aac/mp4", -14, 4,   "youtube",   "youtube"],
    youtube_shorts: ["9:16", "1080x1920", [5, 30, 60, 90],  256 * GB, 30, "h264/aac/mp4", -14, 1.5, "youtube",   "youtube"],
    tiktok:         ["9:16", "1080x1920", [5, 30, 60, 90],  287 * MB, 30, "h264/aac/mp4", -14, 1.5, "instagram", "tiktok"],
    reels:          ["9:16", "1080x1920", [5, 30, 60, 90],  4 * GB,   30, "h264/aac/mp4", -14, 1.5, "instagram", "meta"],
    linkedin:       ["9:16", "1080x1920", [5, 30, 90, 600], 5 * GB,   30, "h264/aac/mp4", -14, 2.5, "youtube",   "linkedin"],
    x:              ["9:16", "1080x1920", [5, 30, 60, 140], 512 * MB, 30, "h264/aac/mp4", -14, 1.5, "x",         "x"],
  });

  await t.test("every row is internally consistent", () => {
    for (const d of Object.values(DESTINATIONS)) {
      const [w, h] = d.aspect.split(":").map(Number);
      assert.equal(d.canvas.width * h, d.canvas.height * w, `${d.id} canvas does not match its aspect`);
      const { min, target, max } = d.length;
      assert.ok(min <= target[0] && target[0] < target[1] && target[1] <= max, `${d.id} target must lie inside min-max`);
      const z = d.captionSafeZone;
      assert.ok(z.top + z.bottom < 0.6 && z.left + z.right < 0.4, `${d.id} safe zone leaves no room for captions`);
    }
    // Short-form aims for 30-60 s and stops at 90 s (owner decision, 2026-10-23).
    for (const id of ["youtube_shorts", "tiktok", "reels"] as const) {
      const { target, max } = DESTINATIONS[id].length;
      assert.deepEqual(target, [30, 60], id);
      assert.equal(max, 90, id);
      assert.ok(target[1] <= max, `${id} target lies outside its max`);
    }
  });

  await t.test("each pacing target points at a real destination or none", () => {
    for (const p of Object.values(PLATFORM_SPECS)) {
      assert.ok(p.destination === null || DESTINATION_IDS.includes(p.destination), p.id);
    }
    assert.equal(draftDestination({ platform: "lesson_explainer" }), "youtube_long");
    assert.equal(draftDestination({ platform: "youtube_shorts", destination: "x" }), "x");
    assert.equal(draftDestination({ platform: "general" }), null);
    // Pacing reads its target from the destination row: one source of truth.
    for (const p of Object.values(PLATFORM_SPECS)) {
      if (p.destination) assert.deepEqual(p.targetDurationRange, DESTINATIONS[p.destination].length.target, p.id);
    }
  });
});

test("a 10-minute long-form passes the long-form cap, not the shorts cap", () => {
  const longUsd = estimateVideoCost(TYPICAL_LONG, CURRENT_STACK).totalInr / USD_TO_INR_RATE;
  const shortUsd = estimateVideoCost(TYPICAL_SHORT, CURRENT_STACK).totalInr / USD_TO_INR_RATE;
  assert.ok(longUsd > shortUsd * 2, "the long-form profile should cost several shorts");

  const dbx = new DraftsDB();
  const long = seedDraft(dbx, { visualConfig: { styleType: "typography", avatarId: null, themeColors: [], destination: "youtube_long" } });
  const short = seedDraft(dbx, { visualConfig: { styleType: "typography", avatarId: null, themeColors: [], destination: "youtube_shorts" } });
  assert.doesNotThrow(() => checkSpend("estimate.long", long, longUsd));
  assert.throws(() => checkSpend("estimate.long", short, longUsd), /BUDGET_CAP_EXCEEDED/);
  assert.doesNotThrow(() => checkSpend("estimate.short", short, shortUsd));
});
