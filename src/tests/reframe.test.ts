import { test } from "node:test";
import assert from "node:assert";
import {
  targetCropSize,
  computeCropPath,
  buildCropXExpression,
  buildReframeFilter,
  sampleTimes,
  type SubjectSample,
} from "../pipeline/reframe";

const SRC_W = 1920;
const SRC_H = 1080;
const VERTICAL = 9 / 16;

test("crop geometry", async (t) => {
  await t.test("fits the tallest 9:16 window inside a 16:9 source", () => {
    const c = targetCropSize(SRC_W, SRC_H, VERTICAL);
    assert.strictEqual(c.height, 1080);
    assert.ok(Math.abs(c.width / c.height - VERTICAL) < 0.01);
    assert.ok(c.width <= SRC_W);
  });

  await t.test("dimensions are always even, because H.264 requires it", () => {
    for (const [w, h] of [[1920, 1080], [1280, 720], [1001, 563], [640, 361]]) {
      const c = targetCropSize(w, h, VERTICAL);
      assert.strictEqual(c.width % 2, 0, `width ${c.width} is odd`);
      assert.strictEqual(c.height % 2, 0, `height ${c.height} is odd`);
    }
  });

  await t.test("falls back to width-limited when the source is already tall", () => {
    const c = targetCropSize(1080, 1920, VERTICAL);
    assert.ok(c.width <= 1080);
    assert.ok(c.height <= 1920);
  });
});

const CROP = targetCropSize(SRC_W, SRC_H, VERTICAL);
const opts = { srcWidth: SRC_W, cropWidth: CROP.width };

test("crop path — clamping", async (t) => {
  await t.test("never lets the window leave the frame, however extreme the subject", () => {
    const samples: SubjectSample[] = [
      { t: 0, centerX: -500 },
      { t: 1, centerX: 5000 },
      { t: 2, centerX: 0 },
      { t: 3, centerX: SRC_W },
    ];
    const path = computeCropPath(samples, opts);
    for (const k of path) {
      assert.ok(k.x >= 0, `x ${k.x} is negative`);
      assert.ok(k.x + CROP.width <= SRC_W + 0.01, `x ${k.x} + crop overruns the source`);
    }
  });

  await t.test("centres the crop when there are no usable samples", () => {
    const path = computeCropPath([], opts);
    assert.strictEqual(path.length, 1);
    assert.strictEqual(path[0].x, (SRC_W - CROP.width) / 2);
  });

  await t.test("discards low-confidence samples instead of smoothing them in", () => {
    // One confident subject on the left, plus garbage on the right the detector
    // was unsure about. The garbage must not drag the frame.
    const samples: SubjectSample[] = [
      { t: 0, centerX: 400, confidence: 0.9 },
      { t: 1, centerX: 1800, confidence: 0.05 },
      { t: 2, centerX: 400, confidence: 0.9 },
    ];
    const path = computeCropPath(samples, { ...opts, minConfidence: 0.3 });
    const maxX = Math.max(...path.map((k) => k.x));
    assert.ok(maxX < 400, `frame drifted to ${maxX}, it should have ignored the unsure sample`);
  });
});

test("crop path — hysteresis and smoothing", async (t) => {
  await t.test("holds still through small wobbles", () => {
    // Subject jitters +/-20px around one spot: the camera should not chase it.
    const samples: SubjectSample[] = [];
    for (let i = 0; i < 20; i++) {
      samples.push({ t: i * 0.5, centerX: 960 + (i % 2 === 0 ? 20 : -20) });
    }
    const path = computeCropPath(samples, { ...opts, deadZonePx: 100 });
    const xs = path.map((k) => k.x);
    const spread = Math.max(...xs) - Math.min(...xs);
    assert.ok(spread < 5, `crop wandered ${spread}px on a subject that barely moved`);
  });

  await t.test("does follow a subject that genuinely crosses the frame", () => {
    const samples: SubjectSample[] = [];
    for (let i = 0; i < 40; i++) {
      samples.push({ t: i * 0.5, centerX: 300 + i * 35 });
    }
    const path = computeCropPath(samples, opts);
    const xs = path.map((k) => k.x);
    assert.ok(Math.max(...xs) - Math.min(...xs) > 200, "crop failed to track a real move");
  });

  await t.test("respects the speed cap on a hard cut across frame", () => {
    const samples: SubjectSample[] = [
      { t: 0, centerX: 200 },
      { t: 0.5, centerX: 1700 },
    ];
    const maxSpeed = 100;
    const path = computeCropPath(samples, { ...opts, maxSpeedPxPerSec: maxSpeed, smoothing: 1 });
    for (let i = 1; i < path.length; i++) {
      const dt = path[i].t - path[i - 1].t;
      const dx = Math.abs(path[i].x - path[i - 1].x);
      assert.ok(dx <= maxSpeed * dt + 0.5, `moved ${dx}px in ${dt}s, over the ${maxSpeed}px/s cap`);
    }
  });

  await t.test("opens already framed on the subject, not easing in from centre", () => {
    const path = computeCropPath([{ t: 0, centerX: 400 }, { t: 1, centerX: 400 }], opts);
    assert.strictEqual(path[0].t, 0);
    const openingCentre = path[0].x + CROP.width / 2;
    assert.ok(Math.abs(openingCentre - 400) < 1, `opened at ${openingCentre}, expected the subject at 400`);
  });
});

test("ffmpeg expression", async (t) => {
  await t.test("a single keyframe compiles to a constant", () => {
    assert.strictEqual(buildCropXExpression([{ t: 0, x: 123.45 }]), "123.45");
  });

  await t.test("interpolates linearly between keyframes", () => {
    const expr = buildCropXExpression([{ t: 0, x: 0 }, { t: 2, x: 100 }]);
    assert.match(expr, /lt\(t,2\.000\)/);
    assert.match(expr, /50\.0000/); // slope = 100px over 2s
  });

  await t.test("decimates a huge path so the per-frame expression stays cheap", () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ t: i * 0.1, x: i }));
    const expr = buildCropXExpression(many, 50);
    const conditions = (expr.match(/lt\(t,/g) ?? []).length;
    assert.ok(conditions <= 51, `expression kept ${conditions} branches, expected <= 51`);
    // The final position must survive decimation or the clip ends mis-framed.
    assert.match(expr, /999/);
  });

  await t.test("empty path yields a valid expression rather than empty output", () => {
    assert.strictEqual(buildCropXExpression([]), "0");
  });

  await t.test("the full chain crops, scales and pins SAR", () => {
    const f = buildReframeFilter([{ t: 0, x: 100 }], CROP, { width: 1080, height: 1920 });
    assert.match(f, /^crop=w=\d+:h=\d+:x='100\.00':y=0/);
    assert.match(f, /scale=1080:1920/);
    assert.match(f, /setsar=1/);
  });
});

test("sampling", async (t) => {
  await t.test("covers the clip at the requested interval", () => {
    const times = sampleTimes(10, 0.5);
    assert.strictEqual(times.length, 20);
    assert.strictEqual(times[0], 0);
    assert.ok(times[times.length - 1] < 10);
  });

  await t.test("a zero-length clip yields no samples", () => {
    assert.deepStrictEqual(sampleTimes(0), []);
  });
});
