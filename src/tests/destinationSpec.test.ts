import test from "node:test";
import assert from "node:assert/strict";
import { DESTINATIONS, DESTINATION_IDS, draftDestination } from "../pipeline/destinationSpec";
import { PLATFORM_SPECS } from "../pipeline/platformSpec";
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
    return [id, [d.aspect, `${d.canvas.width}x${d.canvas.height}`, d.lengthBand, d.maxFileBytes, d.fps,
      `${d.videoCodec}/${d.audioCodec}/${d.container}`, d.loudness.targetLufs, d.maxSpendUsd, d.metadataStyle, d.policyRef]];
  }));
  assert.deepEqual(pinned, {
    youtube_long:   ["16:9", "1920x1080", [60, 3600], 256 * GB, 30, "h264/aac/mp4", -14, 4,   "youtube",   "youtube"],
    youtube_shorts: ["9:16", "1080x1920", [5, 90],    256 * GB, 30, "h264/aac/mp4", -14, 1.5, "youtube",   "youtube"],
    tiktok:         ["9:16", "1080x1920", [5, 90],    287 * MB, 30, "h264/aac/mp4", -14, 1.5, "instagram", "tiktok"],
    reels:          ["9:16", "1080x1920", [5, 90],    4 * GB,   30, "h264/aac/mp4", -14, 1.5, "instagram", "meta"],
    linkedin:       ["9:16", "1080x1920", [5, 600],   5 * GB,   30, "h264/aac/mp4", -14, 2.5, "youtube",   "linkedin"],
    x:              ["9:16", "1080x1920", [5, 140],   512 * MB, 30, "h264/aac/mp4", -14, 1.5, "x",         "x"],
  });

  await t.test("every row is internally consistent", () => {
    for (const d of Object.values(DESTINATIONS)) {
      const [w, h] = d.aspect.split(":").map(Number);
      assert.equal(d.canvas.width * h, d.canvas.height * w, `${d.id} canvas does not match its aspect`);
      assert.ok(d.lengthBand[0] < d.lengthBand[1], d.id);
      const z = d.captionSafeZone;
      assert.ok(z.top + z.bottom < 0.6 && z.left + z.right < 0.4, `${d.id} safe zone leaves no room for captions`);
    }
    // Short-form stops at the product's 90 seconds.
    for (const id of ["youtube_shorts", "tiktok", "reels"] as const) assert.equal(DESTINATIONS[id].lengthBand[1], 90);
  });

  await t.test("each pacing target points at a real destination or none", () => {
    for (const p of Object.values(PLATFORM_SPECS)) {
      assert.ok(p.destination === null || DESTINATION_IDS.includes(p.destination), p.id);
    }
    assert.equal(draftDestination({ platform: "lesson_explainer" }), "youtube_long");
    assert.equal(draftDestination({ platform: "youtube_shorts", destination: "x" }), "x");
    assert.equal(draftDestination({ platform: "general" }), null);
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
