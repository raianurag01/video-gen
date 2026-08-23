import { test } from "node:test";
import path from "path";
import assert from "node:assert";
import {
  planTimelineRender,
  partitionPlan,
  computeCacheKey,
  type RenderPresetKey,
} from "../pipeline/timelineCompiler";
import { applyOps, type Segment, type Timeline } from "../pipeline/timeline";
import { buildVideoFilter } from "../services/segmentRenderer";

const PRESET: RenderPresetKey = {
  width: 1080,
  height: 1920,
  crf: 23,
  ffmpegPreset: "fast",
  fps: 30,
};

const gen = (id: string, sceneId: number, dur: number): Segment => ({
  kind: "generated",
  id,
  sceneId,
  stage: "typography.html",
  durationSeconds: dur,
  audioOffset: 0,
});

const src = (id: string, inP: number, outP: number): Segment => ({
  kind: "source",
  id,
  srcPath: "C:/media/interview.mp4",
  inPoint: inP,
  outPoint: outP,
  audioOffset: 0,
});

const tl = (...segments: Segment[]): Timeline => ({ version: 1, segments, effects: [], transitions: [] });
const opts = { cacheDir: "C:/cache", preset: PRESET };

test("render planning", async (t) => {
  await t.test("emits one unit per segment, in timeline order", () => {
    const plan = planTimelineRender(tl(gen("a", 1, 3), src("b", 0, 5)), opts);
    assert.deepStrictEqual(plan.map((u) => u.segmentId), ["a", "b"]);
    assert.deepStrictEqual(plan.map((u) => u.kind), ["generated", "source"]);
    assert.deepStrictEqual(plan.map((u) => u.durationSeconds), [3, 5]);
  });

  await t.test("routes each effect to the segment that owns it", () => {
    const timeline: Timeline = {
      version: 1,
      segments: [gen("a", 1, 3), gen("b", 2, 3)],
      effects: [
        { id: "e1", target: "a", type: "zoom_punch", at: 0, easing: "ease-out", params: {} },
        { id: "e2", target: "b", type: "desaturate", at: 0, easing: "ease-out", params: {} },
        { id: "e3", target: "a", type: "vignette", at: 1, easing: "ease-out", params: {} },
      ],
      transitions: [],
    };
    const plan = planTimelineRender(timeline, opts);
    assert.deepStrictEqual(plan[0].effects.map((e) => e.id).sort(), ["e1", "e3"]);
    assert.deepStrictEqual(plan[1].effects.map((e) => e.id), ["e2"]);
  });

  await t.test("chunk paths live in the cache dir, named by key", () => {
    const [unit] = planTimelineRender(tl(gen("a", 1, 3)), opts);
    assert.ok(unit.chunkPath.includes(unit.cacheKey));
    assert.ok(unit.chunkPath.endsWith(".mp4"));
  });
});

test("cache keys", async (t) => {
  await t.test("identical content hashes identically", () => {
    const k1 = computeCacheKey(gen("a", 1, 3), [], PRESET);
    const k2 = computeCacheKey(gen("a", 1, 3), [], PRESET);
    assert.strictEqual(k1, k2);
  });

  await t.test("segment id is excluded, so a renamed-but-identical segment reuses its chunk", () => {
    const k1 = computeCacheKey(gen("a", 1, 3), [], PRESET);
    const k2 = computeCacheKey(gen("renamed", 1, 3), [], PRESET);
    assert.strictEqual(k1, k2);
  });

  await t.test("content, preset, effects and fingerprint each change the key", () => {
    const base = computeCacheKey(gen("a", 1, 3), [], PRESET);
    assert.notStrictEqual(base, computeCacheKey(gen("a", 1, 4), [], PRESET));
    assert.notStrictEqual(base, computeCacheKey(gen("a", 2, 3), [], PRESET));
    assert.notStrictEqual(base, computeCacheKey(gen("a", 1, 3), [], { ...PRESET, crf: 28 }));
    assert.notStrictEqual(base, computeCacheKey(gen("a", 1, 3), [], { ...PRESET, fps: 60 }));
    assert.notStrictEqual(
      base,
      computeCacheKey(gen("a", 1, 3), [{ id: "e", target: "a", type: "zoom", at: 0, easing: "ease-out" as const, params: {} }], PRESET)
    );
    assert.notStrictEqual(base, computeCacheKey(gen("a", 1, 3), [], PRESET, "narration-v2"));
  });

  await t.test("effect insertion order does not change the key", () => {
    const e1 = { id: "e1", target: "a", type: "zoom", at: 0, easing: "ease-out" as const, params: {} };
    const e2 = { id: "e2", target: "a", type: "blur", at: 1, easing: "ease-out" as const, params: {} };
    assert.strictEqual(
      computeCacheKey(gen("a", 1, 3), [e1, e2], PRESET),
      computeCacheKey(gen("a", 1, 3), [e2, e1], PRESET)
    );
  });

  await t.test("object key order inside params does not change the key", () => {
    const a = { id: "e", target: "a", type: "zoom", at: 0, easing: "ease-out" as const, params: { x: 1, y: 2 } };
    const b = { id: "e", target: "a", type: "zoom", at: 0, easing: "ease-out" as const, params: { y: 2, x: 1 } };
    assert.strictEqual(
      computeCacheKey(gen("a", 1, 3), [a], PRESET),
      computeCacheKey(gen("a", 1, 3), [b], PRESET)
    );
  });
});

test("incremental re-render — the point of the whole thing", async (t) => {
  await t.test("editing one segment invalidates only that chunk", () => {
    const before = tl(gen("a", 1, 3), gen("b", 2, 4), gen("c", 3, 5));
    const planBefore = planTimelineRender(before, opts);

    // Change only segment b.
    const after = applyOps(before, [{ op: "split", segmentId: "b", at: 2 }]);
    const planAfter = planTimelineRender(after, opts);

    const keysBefore = new Set(planBefore.map((u) => u.cacheKey));
    const survivors = planAfter.filter((u) => keysBefore.has(u.cacheKey));
    // a and c are untouched, so their chunks are still valid.
    assert.strictEqual(survivors.length, 2);
    assert.deepStrictEqual(survivors.map((u) => u.segmentId).sort(), ["a", "c"]);
  });

  await t.test("inserting a clip mid-timeline leaves every other chunk cached", () => {
    const before = tl(gen("a", 1, 3), gen("b", 2, 4));
    const planBefore = planTimelineRender(before, opts);
    const after = applyOps(before, [{ op: "insert", segment: src("new", 0, 2), after: "a" }]);
    const planAfter = planTimelineRender(after, opts);

    const cachedKeys = new Set(planBefore.map((u) => u.cacheKey));
    const { toRender } = partitionPlan(planAfter, (p) =>
      cachedKeys.has(path.basename(p, ".mp4"))
    );
    assert.deepStrictEqual(toRender.map((u) => u.segmentId), ["new"]);
  });

  await t.test("partition splits cached from pending, and de-dups identical segments", () => {
    // Two segments with identical content -> one render, one cache hit.
    const plan = planTimelineRender(tl(gen("a", 1, 3), gen("b", 1, 3)), opts);
    assert.strictEqual(plan[0].cacheKey, plan[1].cacheKey);
    const { toRender, cached } = partitionPlan(plan, () => false);
    assert.strictEqual(toRender.length, 1);
    assert.strictEqual(cached.length, 1);
  });

  await t.test("everything on disk means nothing to render", () => {
    const plan = planTimelineRender(tl(gen("a", 1, 3), gen("b", 2, 4)), opts);
    const { toRender, cached } = partitionPlan(plan, () => true);
    assert.strictEqual(toRender.length, 0);
    assert.strictEqual(cached.length, 2);
  });
});

test("normalization filter", async (t) => {
  await t.test("fits without distorting, pads, and pins the concat-critical properties", () => {
    const f = buildVideoFilter(PRESET);
    assert.match(f, /scale=1080:1920:force_original_aspect_ratio=decrease/);
    assert.match(f, /pad=1080:1920/);
    // These three are exactly what a stream-copy concat cannot tolerate a
    // mismatch in — a regression here is how you get a corrupt join.
    assert.match(f, /setsar=1/);
    assert.match(f, /fps=30/);
    assert.match(f, /format=yuv420p/);
  });

  await t.test("tracks the preset rather than hardcoding portrait", () => {
    const f = buildVideoFilter({ ...PRESET, width: 1920, height: 1080, fps: 60 });
    assert.match(f, /scale=1920:1080/);
    assert.match(f, /fps=60/);
  });
});
test("effect lanes and two-tier caching", async (t) => {
  const withFx = (types: Array<[string, Record<string, unknown>]>): Timeline =>
    applyOps(tl(src("s", 0, 10)), types.map(([type, params]) => ({
      op: "addEffect" as const,
      effect: { target: "s", type, at: 0, params },
    })));

  await t.test("splits effects by the lane the registry declares", () => {
    const timeline = withFx([["grade", { contrast: 1.2 }], ["zoom_punch", {}]]);
    const [unit] = planTimelineRender(timeline, opts);
    assert.strictEqual(unit.ffmpegEffects.length, 2);
    assert.strictEqual(unit.stageEffects.length, 0);
  });

  await t.test("an ffmpeg effect does NOT change the base chunk key", () => {
    // This is the whole point of two tiers: re-grading must not force the
    // expensive stage render (or source extraction) to happen again.
    const plain = planTimelineRender(tl(src("s", 0, 10)), opts);
    const graded = planTimelineRender(withFx([["grade", { contrast: 1.4 }]]), opts);
    assert.strictEqual(graded[0].cacheKey, plain[0].cacheKey, "base key should be untouched");
    assert.ok(graded[0].fxKey, "an fx key should exist");
    assert.notStrictEqual(graded[0].finalChunkPath, graded[0].chunkPath);
  });

  await t.test("changing effect params changes only the fx key", () => {
    const a = planTimelineRender(withFx([["grade", { contrast: 1.2 }]]), opts);
    const b = planTimelineRender(withFx([["grade", { contrast: 1.9 }]]), opts);
    assert.strictEqual(a[0].cacheKey, b[0].cacheKey);
    assert.notStrictEqual(a[0].fxKey, b[0].fxKey);
  });

  await t.test("no effects means no second tier at all", () => {
    const [unit] = planTimelineRender(tl(src("s", 0, 10)), opts);
    assert.strictEqual(unit.fxKey, null);
    assert.strictEqual(unit.finalChunkPath, unit.chunkPath);
  });
});
