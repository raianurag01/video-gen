import { test } from "node:test";
import assert from "node:assert";
import {
  getEffectDef,
  listEffectTypes,
  validateEffect,
  applyEasing,
  EFFECT_DEFS,
} from "../pipeline/effects/registry";
import { applyOps, TimelineOpError, type Segment, type Timeline } from "../pipeline/timeline";

const gen = (id: string, dur: number): Segment => ({
  kind: "generated", id, sceneId: 1, stage: "typography.html", durationSeconds: dur, audioOffset: 0,
});
const src = (id: string, dur: number): Segment => ({
  kind: "source", id, srcPath: "C:/m.mp4", inPoint: 0, outPoint: dur, audioOffset: 0,
});
const tl = (...segments: Segment[]): Timeline => ({ version: 1, segments, effects: [], transitions: [] });

test("registry integrity", async (t) => {
  await t.test("every definition is internally consistent", () => {
    for (const d of EFFECT_DEFS) {
      assert.ok(d.type.length > 0, "type must be non-empty");
      assert.ok(["ffmpeg", "stage"].includes(d.lane), `${d.type} has an unknown lane`);
      assert.ok(d.appliesTo.length > 0, `${d.type} applies to nothing`);
      assert.ok(d.defaultDuration >= 0, `${d.type} has a negative default duration`);
    }
  });

  await t.test("types are unique", () => {
    const types = EFFECT_DEFS.map((d) => d.type);
    assert.strictEqual(new Set(types).size, types.length);
  });

  await t.test("stage-lane effects apply to imported footage too (lane C)", () => {
    // The stage can now composite source video, so a lower third over a phone
    // clip is real. If this ever regresses, graphics would silently vanish from
    // imported footage rather than erroring.
    for (const d of EFFECT_DEFS.filter((x) => x.lane === "stage")) {
      assert.ok(d.appliesTo.includes("source"), `${d.type} should support source segments`);
      assert.ok(d.appliesTo.includes("generated"), `${d.type} should still support generated`);
    }
  });

  await t.test("describe() produces a readable summary from minimal params", () => {
    for (const d of EFFECT_DEFS) {
      const minimal =
        d.type === "counter" ? { to: 100 }
        : d.type === "lower_third" ? { title: "Name" }
        : d.type === "callout" ? { label: "here" }
        : d.type === "quote_card" ? { quote: "words" }
        : {};
      const parsed = d.params.safeParse(minimal);
      assert.ok(parsed.success, `${d.type} cannot parse its own minimal params`);
      assert.ok(d.describe(parsed.data).length > 0, `${d.type} describes itself as empty`);
    }
  });
});

test("validation", async (t) => {
  await t.test("an unknown type is rejected and lists what exists", () => {
    const r = validateEffect("make_it_pop", {});
    assert.strictEqual(r.ok, false);
    assert.match(r.error!, /unknown effect type/);
    assert.match(r.error!, /zoom_punch/, "the error should name valid types");
  });

  await t.test("bad params are rejected with the offending field named", () => {
    const r = validateEffect("zoom_punch", { scale: "banana" });
    assert.strictEqual(r.ok, false);
    assert.match(r.error!, /scale/);
  });

  await t.test("out-of-range params are rejected", () => {
    assert.strictEqual(validateEffect("zoom_punch", { scale: 99 }).ok, false);
    assert.strictEqual(validateEffect("desaturate", { amount: 5 }).ok, false);
  });

  await t.test("defaults are filled in", () => {
    const r = validateEffect("zoom_punch", {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.params!.scale, 1.15);
  });

  await t.test("a required param cannot be omitted", () => {
    assert.strictEqual(validateEffect("counter", {}).ok, false);
    assert.strictEqual(validateEffect("counter", { to: 500 }).ok, true);
  });

  await t.test("an effect is rejected for a segment kind it cannot attach to", () => {
    assert.strictEqual(validateEffect("lower_third", { title: "x" }, "generated").ok, true);
    assert.strictEqual(validateEffect("lower_third", { title: "x" }, "source").ok, true);
    // speed_ramp is source-only, so a generated segment is still refused.
    const r = validateEffect("speed_ramp", {}, "generated");
    assert.strictEqual(r.ok, false);
  });

  await t.test("lookup helpers agree with the table", () => {
    assert.ok(listEffectTypes().includes("zoom_punch"));
    assert.strictEqual(getEffectDef("zoom_punch")?.lane, "ffmpeg");
    assert.strictEqual(getEffectDef("lower_third")?.lane, "stage");
    assert.strictEqual(getEffectDef("nope"), undefined);
  });
});

test("addEffect now goes through the registry", async (t) => {
  await t.test("a silent no-op is now a loud rejection", () => {
    // The whole point: before the registry this validated, entered the timeline,
    // busted a cache key, and rendered nothing at all.
    assert.throws(
      () => applyOps(tl(gen("a", 10)), [
        { op: "addEffect", effect: { target: "a", type: "make_it_pop", at: 1 } },
      ]),
      TimelineOpError
    );
  });

  await t.test("registry defaults are applied on the way in", () => {
    const after = applyOps(tl(gen("a", 10)), [
      { op: "addEffect", effect: { target: "a", type: "zoom_punch", at: 1 } },
    ]);
    const e = after.effects[0];
    assert.strictEqual(e.duration, 0.4, "default duration should come from the registry");
    assert.strictEqual(e.easing, "ease-out");
    assert.strictEqual(e.z, 0, "default z should come from the registry");
    assert.strictEqual(e.params.scale, 1.15);
  });

  await t.test("stacking order comes from the registry", () => {
    const after = applyOps(tl(gen("a", 10)), [
      { op: "addEffect", effect: { target: "a", type: "lower_third", at: 0, params: { title: "Name" } } },
      { op: "addEffect", effect: { target: "a", type: "progress_bar", at: 0 } },
    ]);
    const lower = after.effects.find((e) => e.type === "lower_third")!;
    const bar = after.effects.find((e) => e.type === "progress_bar")!;
    assert.ok(bar.z! > lower.z!, "the progress bar should paint above a lower third");
  });

  await t.test("a stage effect on imported footage is now accepted", () => {
    const after = applyOps(tl(src("s", 10)), [
      { op: "addEffect", effect: { target: "s", type: "lower_third", at: 0, params: { title: "x" } } },
    ]);
    assert.strictEqual(after.effects.length, 1);
    assert.strictEqual(after.effects[0].target, "s");
  });
});

test("split re-homes effects (regression)", async (t) => {
  await t.test("an effect past the cut moves to the tail, rebased", () => {
    // Before this fix the effect stayed on a 2s head at t=8 and never fired.
    const before = applyOps(tl(gen("a", 10)), [
      { op: "addEffect", effect: { target: "a", type: "zoom_punch", at: 8 } },
    ]);
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 2, leftId: "h", rightId: "t" }]);
    const e = after.effects[0];
    assert.strictEqual(e.target, "t", "effect should have moved to the tail");
    assert.strictEqual(e.at, 6, "and been rebased to the tail's own timeline");
  });

  await t.test("an effect before the cut stays on the head", () => {
    const before = applyOps(tl(gen("a", 10)), [
      { op: "addEffect", effect: { target: "a", type: "zoom_punch", at: 1 } },
    ]);
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 5, leftId: "h", rightId: "t" }]);
    assert.strictEqual(after.effects[0].target, "h");
    assert.strictEqual(after.effects[0].at, 1);
  });

  await t.test("an effect straddling the cut is truncated at the boundary", () => {
    const before = applyOps(tl(gen("a", 10)), [
      { op: "addEffect", effect: { target: "a", type: "ken_burns", at: 1, duration: 6 } },
    ]);
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 4, leftId: "h", rightId: "t" }]);
    const e = after.effects[0];
    assert.strictEqual(e.target, "h");
    assert.strictEqual(e.duration, 3, "duration should clamp to the cut, not overrun it");
  });

  await t.test("every effect still sits inside the segment it targets", () => {
    const before = applyOps(tl(gen("a", 12)), [
      { op: "addEffect", effect: { target: "a", type: "zoom_punch", at: 2 } },
      { op: "addEffect", effect: { target: "a", type: "vignette", at: 9 } },
    ]);
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 5 }]);
    for (const e of after.effects) {
      const seg = after.segments.find((s) => s.id === e.target)!;
      const dur = seg.kind === "source" ? seg.outPoint - seg.inPoint : seg.durationSeconds;
      assert.ok(e.at <= dur, `effect at ${e.at} orphaned on a ${dur}s segment`);
    }
  });
});

test("easing", async (t) => {
  await t.test("all curves start at 0 and end at 1", () => {
    for (const e of ["linear", "ease-in", "ease-out", "ease-in-out"] as const) {
      assert.strictEqual(applyEasing(0, e), 0);
      assert.strictEqual(applyEasing(1, e), 1);
    }
  });

  await t.test("progress is clamped outside 0-1", () => {
    assert.strictEqual(applyEasing(-5, "linear"), 0);
    assert.strictEqual(applyEasing(5, "linear"), 1);
  });

  await t.test("ease-out leads, ease-in lags", () => {
    assert.ok(applyEasing(0.5, "ease-out") > 0.5);
    assert.ok(applyEasing(0.5, "ease-in") < 0.5);
  });
});
