import test from "node:test";
import assert from "node:assert/strict";
import {
  LIMITS,
  computeTarget,
  planShotMatch,
  planShotMatchOps,
  type ShotStats,
} from "../pipeline/shotMatch";
import { getEffectDef, validateEffect } from "../pipeline/effects/registry";

// Approximate measurements of the six photographs the first live render used.
// The airport kiosk is bright and near-neutral; the arena is dark and heavily
// blue-magenta; the laser portrait is nearly black. Cut together they read as a
// mood board, which is the problem this pass exists to fix.
const REAL_SET: ShotStats[] = [
  { segmentId: "arena",   yavg: 62,  yspread: 150, uavg: 148, vavg: 140, uspread: 80, vspread: 56 },
  { segmentId: "setup",   yavg: 78,  yspread: 165, uavg: 142, vavg: 136, uspread: 62, vspread: 44 },
  { segmentId: "kiosk",   yavg: 186, yspread: 190, uavg: 126, vavg: 130, uspread: 26, vspread: 26 },
  { segmentId: "noodles", yavg: 120, yspread: 175, uavg: 122, vavg: 138, uspread: 38, vspread: 50 },
  { segmentId: "server",  yavg: 54,  yspread: 160, uavg: 130, vavg: 150, uspread: 26, vspread: 86 },
  { segmentId: "laser",   yavg: 28,  yspread: 205, uavg: 124, vavg: 168, uspread: 32, vspread: 140 },
];

const by = (rs: ReturnType<typeof planShotMatch>, id: string) => rs.find((r) => r.segmentId === id)!;

test("shot-match target", async (t) => {
  // A mean would be dragged by the near-black laser portrait and the blown-out
  // kiosk, mis-grading the four normal shots to fix two outliers. The median
  // moves the outliers toward the group, which is the right direction.
  await t.test("uses the median, so one extreme shot cannot drag the set", () => {
    const target = computeTarget(REAL_SET);
    const mean = REAL_SET.reduce((a, s) => a + s.yavg, 0) / REAL_SET.length;
    assert.equal(target.yavg, 70); // median of 28,54,62,78,120,186
    assert.ok(target.yavg < mean, `median ${target.yavg} should sit below mean ${mean.toFixed(1)}`);
  });

  await t.test("one extra extreme shot barely moves the target", () => {
    const withOutlier = [...REAL_SET, { segmentId: "white", yavg: 250, yspread: 40, uavg: 128, vavg: 128, uspread: 20, vspread: 20 }];
    const before = computeTarget(REAL_SET).yavg;
    const after = computeTarget(withOutlier).yavg;
    assert.ok(Math.abs(after - before) < 15, `target moved ${Math.abs(after - before)}`);
  });
});

test("shot-match planning", async (t) => {
  await t.test("pulls a bright outlier down and a dark one up", () => {
    const rs = planShotMatch(REAL_SET);
    assert.ok(by(rs, "kiosk").params.brightness < 0, "the bright kiosk should darken");
    assert.ok(by(rs, "laser").params.brightness > 0, "the near-black portrait should lift");
  });

  // The bound is the whole safety story. Correcting a genuinely extreme shot all
  // the way to the group average produces grey skin and crushed blacks, which
  // looks worse than the inconsistency it set out to fix.
  await t.test("no correction exceeds the stated limits", () => {
    for (const r of planShotMatch(REAL_SET, 1)) {
      assert.ok(Math.abs(r.params.brightness) <= LIMITS.brightness + 1e-9, r.segmentId);
      assert.ok(r.params.contrast >= LIMITS.contrastLow - 1e-9, r.segmentId);
      assert.ok(r.params.contrast <= LIMITS.contrastHigh + 1e-9, r.segmentId);
      assert.ok(r.params.saturation >= LIMITS.saturationLow - 1e-9, r.segmentId);
      assert.ok(r.params.saturation <= LIMITS.saturationHigh + 1e-9, r.segmentId);
    }
  });

  await t.test("strength scales the correction and zero disables it", () => {
    // "setup" is only 8 luma off the target, so it sits inside the brightness
    // bound and the scaling is visible. Picking an extreme shot here would show
    // nothing: an outlier hits the clamp at every strength, which is the bound
    // doing its job rather than the scaling failing.
    const full = by(planShotMatch(REAL_SET, 1), "setup").params.brightness;
    const half = by(planShotMatch(REAL_SET, 0.5), "setup").params.brightness;
    const none = by(planShotMatch(REAL_SET, 0), "setup").params;
    assert.ok(Math.abs(half) < Math.abs(full), `half ${half} vs full ${full}`);
    assert.equal(none.brightness, 0);
    assert.equal(none.contrast, 1);
    assert.equal(none.saturation, 1);
  });

  await t.test("an already-consistent set needs no correction at all", () => {
    const flat: ShotStats[] = ["a", "b", "c"].map((segmentId) => ({
      segmentId, yavg: 120, yspread: 170, uavg: 128, vavg: 128, uspread: 40, vspread: 40,
    }));
    assert.ok(planShotMatch(flat).every((r) => !r.needed));
    assert.equal(planShotMatchOps(flat).length, 0, "a consistent set must not bust the cache");
  });

  await t.test("a single shot has nothing to match and is left alone", () => {
    const rs = planShotMatch([REAL_SET[0]]);
    assert.equal(rs.length, 1);
    assert.equal(rs[0].needed, false);
    assert.deepEqual(rs[0].params, { brightness: 0, contrast: 1, saturation: 1 });
  });

  // A near-solid frame measures almost no spread. Dividing by it naively demands
  // a huge contrast multiplier, which the limits catch — but the guard keeps the
  // arithmetic finite rather than relying on the clamp to hide an infinity.
  await t.test("a near-flat frame cannot produce a runaway contrast", () => {
    const set: ShotStats[] = [
      { segmentId: "flat", yavg: 128, yspread: 0, uavg: 128, vavg: 128, uspread: 20, vspread: 20 },
      { segmentId: "norm", yavg: 120, yspread: 180, uavg: 128, vavg: 128, uspread: 20, vspread: 20 },
      { segmentId: "norm2", yavg: 122, yspread: 175, uavg: 128, vavg: 128, uspread: 20, vspread: 20 },
    ];
    const c = by(planShotMatch(set), "flat").params.contrast;
    assert.ok(Number.isFinite(c) && c <= LIMITS.contrastHigh, String(c));
  });

  await t.test("a fully neutral shot cannot divide by zero chroma", () => {
    const set: ShotStats[] = [
      { segmentId: "grey", yavg: 128, yspread: 170, uavg: 128, vavg: 128, uspread: 20, vspread: 20 },
      { segmentId: "warm", yavg: 130, yspread: 170, uavg: 150, vavg: 150, uspread: 86, vspread: 86 },
      { segmentId: "warm2", yavg: 126, yspread: 170, uavg: 148, vavg: 152, uspread: 80, vspread: 92 },
    ];
    const s = by(planShotMatch(set), "grey").params.saturation;
    assert.ok(Number.isFinite(s), String(s));
  });

  await t.test("only shots that need it emit an op", () => {
    const ops = planShotMatchOps(REAL_SET);
    assert.ok(ops.length > 0);
    assert.ok(ops.length <= REAL_SET.length);
    assert.ok(ops.every((o) => o.effect.type === "grade"));
  });

  // The ops go straight into applyOps, so every one must satisfy the registry's
  // own param schema or the pass fails at the last step.
  await t.test("every emitted op validates against the grade effect", () => {
    for (const op of planShotMatchOps(REAL_SET)) {
      const check = validateEffect(op.effect.type, op.effect.params, "image");
      assert.ok(check.ok, `${op.effect.target}: ${check.error}`);
    }
  });
});

test("ken burns pan", async (t) => {
  const def = getEffectDef("ken_burns")!;
  const ctx = { width: 1080, height: 1920, fps: 30, at: 0, duration: 3 };
  const build = (params: Record<string, unknown>) =>
    def.ffmpeg!(def.params.parse(params), ctx as any);

  await t.test("defaults to centred, exactly as before", () => {
    assert.match(build({}), /x='iw\/2-\(iw\/zoom\/2\)'/);
  });

  // The gap that made the first render look machine-made: every move was a
  // dead-centre push, so alternating in/out was the only variety available and
  // at a glance in and out look the same.
  await t.test("a horizontal pan drifts x and holds y centred", () => {
    const f = build({ pan: "right", fromScale: 1.2, toScale: 1.3 });
    assert.match(f, /x='\(iw-iw\/zoom\)\/2\+/);
    assert.match(f, /y='\(ih-ih\/zoom\)\/2'/);
  });

  await t.test("left and right drift in opposite senses", () => {
    const r = build({ pan: "right", fromScale: 1.2 });
    const l = build({ pan: "left", fromScale: 1.2 });
    assert.ok(r.includes("/2+"), r.slice(0, 90));
    assert.ok(l.includes("/2-"), l.slice(0, 90));
    assert.notEqual(r, l);
  });

  await t.test("vertical pans move y and hold x centred", () => {
    assert.match(build({ pan: "up", fromScale: 1.2 }), /y='\(ih-ih\/zoom\)\/2-/);
    assert.match(build({ pan: "down", fromScale: 1.2 }), /y='\(ih-ih\/zoom\)\/2\+/);
  });

  // Expressed as a fraction of the LIVE (iw-iw/zoom) range, the crop origin can
  // never leave the frame at any zoom — including zoom=1, where the range is
  // zero and the pan simply produces no motion.
  await t.test("the drift is always a fraction of the live zoom range", () => {
    for (const dir of ["left", "right", "up", "down"]) {
      const f = build({ pan: dir, fromScale: 1.0, toScale: 1.0, panAmount: 1 });
      // Both coordinates are expressed purely as fractions of the live range,
      // so no clip()/min()/max() guard on the POSITION is ever needed. (The
      // progress term legitimately contains max(0,..) — that clamps time, not
      // position, and lives in the z expression.)
      const coords = f.slice(f.indexOf(":x='"));
      assert.ok(/\(iw-iw\/zoom\)|\(ih-ih\/zoom\)/.test(coords), dir);
      assert.ok(!/clip\(/.test(coords), `${dir} should need no clamping`);
    }
  });

  await t.test("panAmount scales the traversal", () => {
    assert.ok(build({ pan: "right", panAmount: 0.2 }).includes("*0.200*"));
    assert.ok(build({ pan: "right", panAmount: 1 }).includes("*1.000*"));
  });

  await t.test("describe mentions the drift so an agent can read it back", () => {
    assert.match(def.describe(def.params.parse({ pan: "left" })), /drifting left/);
    assert.doesNotMatch(def.describe(def.params.parse({})), /drifting/);
  });
});
