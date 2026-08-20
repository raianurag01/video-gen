import { test } from "node:test";
import assert from "node:assert";
import {
  fingerprint,
  frameDistance,
  hammingDistance,
  histogramDistance,
  selectKeyframes,
  keyframeReport,
  type RawFrame,
} from "../pipeline/keyframes";

const W = 32, H = 32;

/** A flat colour frame. */
function solid(t: number, r: number, g: number, b: number): RawFrame {
  const pixels = new Uint8Array(W * H * 3);
  for (let i = 0; i < pixels.length; i += 3) { pixels[i] = r; pixels[i + 1] = g; pixels[i + 2] = b; }
  return { t, width: W, height: H, pixels, channels: 3 };
}

/** A vertical split, with the boundary at `x` — moving it simulates a pan. */
function split(t: number, x: number): RawFrame {
  const pixels = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let px = 0; px < W; px++) {
      const i = (y * W + px) * 3;
      const v = px < x ? 20 : 230;
      pixels[i] = v; pixels[i + 1] = v; pixels[i + 2] = v;
    }
  }
  return { t, width: W, height: H, pixels, channels: 3 };
}

/**
 * A striped pattern whose phase shifts — a realistic pan, where structure is
 * present throughout rather than the frame going uniformly flat at each end.
 */
function stripes(t: number, offset: number): RawFrame {
  const pixels = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let px = 0; px < W; px++) {
      const i = (y * W + px) * 3;
      const v = Math.floor((px + offset) / 4) % 2 === 0 ? 30 : 220;
      pixels[i] = v; pixels[i + 1] = v; pixels[i + 2] = v;
    }
  }
  return { t, width: W, height: H, pixels, channels: 3 };
}

/** Same content, uniformly brighter — a lighting change, not a cut. */
function brighter(frame: RawFrame, delta: number): RawFrame {
  const pixels = new Uint8Array(frame.pixels.length);
  for (let i = 0; i < pixels.length; i++) pixels[i] = Math.min(255, frame.pixels[i] + delta);
  return { ...frame, pixels };
}

test("perceptual distance", async (t) => {
  await t.test("a frame is identical to itself", () => {
    const f = fingerprint(split(0, 16));
    assert.strictEqual(frameDistance(f, f), 0);
  });

  await t.test("two different shots are far apart", () => {
    const a = fingerprint(split(0, 4));
    const b = fingerprint(split(1, 28));
    assert.ok(frameDistance(a, b) > 0.2, `distance was only ${frameDistance(a, b)}`);
  });

  await t.test("a brightness shift is NOT treated as a cut", () => {
    // This is the whole reason for a difference hash over raw pixel diffing:
    // a light change or an exposure ramp must not read as a new shot.
    const base = split(0, 16);
    const a = fingerprint(base);
    const b = fingerprint(brighter(base, 25));
    assert.ok(frameDistance(a, b) < 0.1, `brightness shift scored ${frameDistance(a, b)}`);
  });

  await t.test("a colour change with identical structure is still noticed", () => {
    // The histogram component exists for exactly this: same layout, new palette.
    const a = fingerprint(solid(0, 200, 20, 20));
    const b = fingerprint(solid(1, 20, 20, 200));
    assert.ok(frameDistance(a, b) > 0.1, `colour change scored ${frameDistance(a, b)}`);
  });

  await t.test("distances stay within 0..1", () => {
    const a = fingerprint(solid(0, 0, 0, 0));
    const b = fingerprint(solid(1, 255, 255, 255));
    const d = frameDistance(a, b);
    assert.ok(d >= 0 && d <= 1, `distance ${d} out of range`);
  });

  await t.test("component metrics behave", () => {
    assert.strictEqual(hammingDistance(new Uint8Array([1, 0, 1]), new Uint8Array([1, 0, 1])), 0);
    assert.strictEqual(hammingDistance(new Uint8Array([1, 1, 1]), new Uint8Array([0, 0, 0])), 1);
    const h = new Float64Array([0.5, 0.5]);
    assert.strictEqual(histogramDistance(h, h), 0);
    assert.strictEqual(histogramDistance(new Float64Array([1, 0]), new Float64Array([0, 1])), 1);
  });
});

test("keyframe selection", async (t) => {
  await t.test("a static shot collapses to very few frames", () => {
    // 40 identical frames should not cost 40 vision calls.
    const prints = Array.from({ length: 40 }, (_, i) => fingerprint(solid(i * 0.25, 100, 100, 100)));
    const kept = selectKeyframes(prints, { maxGapSeconds: 4 });
    assert.ok(kept.length <= 4, `kept ${kept.length} frames of a static shot`);
    const report = keyframeReport(prints.length, kept.length);
    assert.ok(report.droppedPercent > 85, `only dropped ${report.droppedPercent}%`);
  });

  await t.test("every hard cut is caught", () => {
    const prints = [
      fingerprint(split(0.0, 4)),
      fingerprint(split(0.5, 4)),
      fingerprint(split(1.0, 28)),  // cut
      fingerprint(split(1.5, 28)),
      fingerprint(split(2.0, 4)),   // cut back
    ];
    const kept = selectKeyframes(prints, { threshold: 0.15, maxGapSeconds: 99 });
    assert.ok(kept.some((k) => Math.abs(k.t - 1.0) < 0.01), "missed the cut at 1.0s");
    assert.ok(kept.some((k) => Math.abs(k.t - 2.0) < 0.01), "missed the cut at 2.0s");
  });

  await t.test("the first frame is always kept", () => {
    const kept = selectKeyframes([fingerprint(solid(0, 50, 50, 50))]);
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].reason, "first");
  });

  await t.test("a slow pan is sampled along its length, not just at the start", () => {
    // Distance is measured against the last KEPT frame precisely so a gradual
    // move accumulates. Comparing to the previous frame would score every step
    // as tiny and represent the entire pan with one frame.
    const prints = Array.from({ length: 30 }, (_, i) => fingerprint(stripes(i * 0.2, i)));
    const kept = selectKeyframes(prints, { threshold: 0.15, maxGapSeconds: 99 });
    assert.ok(kept.length >= 3, `a full pan across frame kept only ${kept.length} frames`);
  });

  await t.test("a long static stretch still gets periodic samples", () => {
    const prints = Array.from({ length: 60 }, (_, i) => fingerprint(solid(i * 0.5, 90, 90, 90)));
    const kept = selectKeyframes(prints, { maxGapSeconds: 5 });
    assert.ok(kept.length >= 5, "a 30s static shot should still be sampled periodically");
    assert.ok(kept.slice(1).every((k) => k.reason === "max-gap"));
  });

  await t.test("minGapSeconds prevents a burst of near-simultaneous frames", () => {
    const prints = Array.from({ length: 20 }, (_, i) => fingerprint(split(i * 0.01, i * 1.5)));
    const kept = selectKeyframes(prints, { minGapSeconds: 0.5, maxGapSeconds: 99 });
    for (let i = 1; i < kept.length; i++) {
      assert.ok(kept[i].t - kept[i - 1].t >= 0.5 - 1e-6, "frames kept too close together");
    }
  });

  await t.test("maxFrames trims to the most distinctive, keeping the opener", () => {
    const prints = Array.from({ length: 50 }, (_, i) => fingerprint(split(i * 0.3, (i * 7) % W)));
    const kept = selectKeyframes(prints, { threshold: 0.05, maxGapSeconds: 99, maxFrames: 6 });
    assert.strictEqual(kept.length, 6);
    assert.strictEqual(kept[0].reason, "first", "the opening frame must survive the trim");
    for (let i = 1; i < kept.length; i++) {
      assert.ok(kept[i].t > kept[i - 1].t, "output must stay in time order");
    }
  });

  await t.test("an empty input yields no keyframes", () => {
    assert.deepStrictEqual(selectKeyframes([]), []);
  });

  await t.test("unsorted input is handled", () => {
    const prints = [
      fingerprint(solid(2, 10, 10, 10)),
      fingerprint(solid(0, 200, 10, 10)),
      fingerprint(solid(1, 10, 200, 10)),
    ];
    const kept = selectKeyframes(prints, { threshold: 0.05, maxGapSeconds: 99 });
    assert.strictEqual(kept[0].t, 0, "should start from the earliest frame");
  });
});

test("reporting", async (t) => {
  await t.test("summarises what was dropped", () => {
    assert.deepStrictEqual(keyframeReport(100, 10), { sampled: 100, kept: 10, droppedPercent: 90 });
    assert.deepStrictEqual(keyframeReport(0, 0), { sampled: 0, kept: 0, droppedPercent: 0 });
  });
});
