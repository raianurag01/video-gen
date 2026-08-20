import { test } from "node:test";
import assert from "node:assert";
import {
  estimateImageTokens,
  optimalVisionSize,
  visionSaving,
  framesWithinBudget,
} from "../core/visionBudget";

const HD_VERTICAL = { width: 1080, height: 1920 };
const UHD = { width: 3840, height: 2160 };

test("gemini tiling", async (t) => {
  await t.test("a small image is a single tile", () => {
    assert.strictEqual(estimateImageTokens({ width: 384, height: 384 }, "gemini"), 258);
    assert.strictEqual(estimateImageTokens({ width: 200, height: 100 }, "gemini"), 258);
  });

  await t.test("the real cliff is at 768, not 384", () => {
    // Worth pinning down, because the obvious reading of the docs is wrong:
    // everything up to 768 resolves to ONE tile, so downscaling to 384 costs
    // three quarters of the detail and saves nothing at all.
    assert.strictEqual(estimateImageTokens({ width: 384, height: 384 }, "gemini"), 258);
    assert.strictEqual(estimateImageTokens({ width: 768, height: 768 }, "gemini"), 258);
    assert.strictEqual(estimateImageTokens({ width: 769, height: 769 }, "gemini"), 4 * 258);
  });

  await t.test("a full-size render costs many tiles", () => {
    // 1080x1920 -> 2 cols x 3 rows of 768px tiles.
    assert.strictEqual(estimateImageTokens(HD_VERTICAL, "gemini"), 6 * 258);
  });

  await t.test("cost scales with tile count, not pixel count", () => {
    const a = estimateImageTokens({ width: 769, height: 100 }, "gemini");
    const b = estimateImageTokens({ width: 1536, height: 100 }, "gemini");
    assert.strictEqual(a, 2 * 258);
    assert.strictEqual(b, 2 * 258, "both span two tile columns, so both cost the same");
  });
});

test("openai tiling", async (t) => {
  await t.test("low detail is a flat fee regardless of size", () => {
    assert.strictEqual(estimateImageTokens(UHD, "openai", "low"), 85);
    assert.strictEqual(estimateImageTokens({ width: 64, height: 64 }, "openai", "low"), 85);
  });

  await t.test("high detail charges a base plus per-tile", () => {
    const cost = estimateImageTokens({ width: 512, height: 512 }, "openai", "high");
    assert.strictEqual(cost, 85 + 170);
  });

  await t.test("huge images are normalised before tiling, so cost is bounded", () => {
    const uhd = estimateImageTokens(UHD, "openai", "high");
    const doubled = estimateImageTokens({ width: 7680, height: 4320 }, "openai", "high");
    assert.strictEqual(uhd, doubled, "past the normalisation limit, more pixels cost nothing extra");
  });
});

test("anthropic pixel scaling", async (t) => {
  await t.test("cost is proportional to pixel count", () => {
    const small = estimateImageTokens({ width: 500, height: 500 }, "anthropic");
    const big = estimateImageTokens({ width: 1000, height: 1000 }, "anthropic");
    // 4x the pixels, ~4x the tokens.
    assert.ok(big > small * 3.5 && big < small * 4.5, `${small} -> ${big}`);
  });

  await t.test("cost stops rising past the long-edge cap", () => {
    const atCap = estimateImageTokens({ width: 1568, height: 1568 }, "anthropic");
    const overCap = estimateImageTokens({ width: 5000, height: 5000 }, "anthropic");
    assert.strictEqual(atCap, overCap, "the API downscales past the cap, so uploading more is waste");
  });
});

test("choosing a downscale target", async (t) => {
  await t.test("gemini: collapse to a single tile, keeping as much detail as possible", () => {
    const opt = optimalVisionSize(HD_VERTICAL, "gemini");
    assert.strictEqual(estimateImageTokens(opt, "gemini"), 258, "must be one tile");
    assert.ok(Math.max(opt.width, opt.height) > 384,
      `should use the full single-tile budget, got ${opt.width}x${opt.height}`);
    assert.ok(Math.max(opt.width, opt.height) <= 768);
  });

  await t.test("aspect ratio is preserved", () => {
    const opt = optimalVisionSize(HD_VERTICAL, "gemini");
    const before = HD_VERTICAL.width / HD_VERTICAL.height;
    const after = opt.width / opt.height;
    assert.ok(Math.abs(before - after) < 0.02, `${before} vs ${after}`);
  });

  await t.test("an already-small image is left alone", () => {
    const tiny = { width: 100, height: 80 };
    assert.deepStrictEqual(optimalVisionSize(tiny, "gemini"), tiny);
  });

  await t.test("never produces a zero dimension on an extreme aspect", () => {
    const opt = optimalVisionSize({ width: 4000, height: 20 }, "gemini");
    assert.ok(opt.width >= 1 && opt.height >= 1, `${opt.width}x${opt.height}`);
  });
});

test("the saving this actually buys", async (t) => {
  await t.test("downscaling a full render before a vision call is a 6x cut", () => {
    const s = visionSaving(HD_VERTICAL, "gemini");
    assert.strictEqual(s.originalTokens, 1548);
    assert.strictEqual(s.optimisedTokens, 258);
    assert.ok(s.savedPercent > 80, `only saved ${s.savedPercent}%`);
  });

  await t.test("4K footage is far worse if sent raw", () => {
    const s = visionSaving(UHD, "gemini");
    assert.ok(s.savedTokens > 1000, `saved only ${s.savedTokens} tokens`);
  });

  await t.test("nothing to save on an already-optimal image", () => {
    const s = visionSaving({ width: 300, height: 200 }, "gemini");
    assert.strictEqual(s.savedTokens, 0);
    assert.strictEqual(s.savedPercent, 0);
  });
});

test("frame budgeting for video", async (t) => {
  await t.test("says how many frames a budget affords", () => {
    // 10k tokens / 258 per optimised frame.
    assert.strictEqual(framesWithinBudget(HD_VERTICAL, 10_000, "gemini"), 38);
  });

  await t.test("optimising multiplies how much of a clip you can look at", () => {
    const optimised = framesWithinBudget(HD_VERTICAL, 10_000, "gemini");
    const raw = Math.floor(10_000 / estimateImageTokens(HD_VERTICAL, "gemini"));
    assert.ok(optimised > raw * 5, `${raw} raw vs ${optimised} optimised frames`);
  });
});
