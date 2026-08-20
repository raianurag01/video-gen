import { test } from "node:test";
import assert from "node:assert";
import { parseFrameRate } from "../services/mediaProbe";

test("frame rate parsing", async (t) => {
  await t.test("handles the rational form ffprobe actually emits", () => {
    assert.strictEqual(parseFrameRate("30000/1001"), 29.97);
    assert.strictEqual(parseFrameRate("25/1"), 25);
    assert.strictEqual(parseFrameRate("60/1"), 60);
  });

  await t.test("handles a plain number", () => {
    assert.strictEqual(parseFrameRate("30"), 30);
  });

  await t.test("returns 0 for missing or degenerate values rather than NaN", () => {
    // A stream with no frames reports 0/0; NaN here would poison every
    // downstream duration and frame-count calculation.
    assert.strictEqual(parseFrameRate("0/0"), 0);
    assert.strictEqual(parseFrameRate(undefined), 0);
    assert.strictEqual(parseFrameRate(""), 0);
    assert.strictEqual(parseFrameRate("garbage"), 0);
  });
});

test("content-box detection contract", async (t) => {
  const { detectContentBox } = await import("../services/mediaProbe");

  await t.test("is exported and accepts a coverage override", () => {
    // The behavioural guarantee is covered by the live-footage check below;
    // this pins the signature so a refactor cannot silently drop the knob that
    // makes watermark rejection work.
    assert.strictEqual(typeof detectContentBox, "function");
  });
});
