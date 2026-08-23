import test from "node:test";
import assert from "node:assert/strict";
import {
  SegmentSchema,
  TimelineSchema,
  applyOps,
  segmentDuration,
  timelineDuration,
  type Timeline,
} from "../pipeline/timeline";
import { planTimelineRender, type RenderPresetKey } from "../pipeline/timelineCompiler";
import { buildImageFilter } from "../services/segmentRenderer";
import { exifTransposeFilter } from "../services/mediaProbe";

const PRESET: RenderPresetKey = {
  width: 1080, height: 1920, crf: 23, ffmpegPreset: "fast", fps: 30,
};

function img(id: string, durationSeconds: number, extra: Record<string, unknown> = {}) {
  return { id, kind: "image" as const, srcPath: `C:/photos/${id}.jpg`, durationSeconds, audioOffset: 0, fit: "blur-pad" as const, ...extra };
}

function timeline(...segments: unknown[]): Timeline {
  return TimelineSchema.parse({ segments, effects: [] });
}

test("the image segment", async (t) => {
  await t.test("parses and defaults to blur-pad", () => {
    const seg = SegmentSchema.parse({
      id: "i1", kind: "image", srcPath: "C:/photos/a.jpg", durationSeconds: 3,
    });
    assert.equal(seg.kind, "image");
    // Portrait photos on a landscape canvas are the common case, and cover
    // would crop people's heads off. The default has to be the safe one.
    assert.equal(seg.kind === "image" && seg.fit, "blur-pad");
    assert.equal(seg.audioOffset, 0);
  });

  await t.test("contributes its duration to the timeline", () => {
    const tl = timeline(img("a", 3), img("b", 4.5));
    assert.equal(segmentDuration(tl.segments[0]), 3);
    assert.equal(timelineDuration(tl), 7.5);
  });

  await t.test("a negative or zero duration is rejected at the schema", () => {
    assert.throws(() => SegmentSchema.parse({
      id: "i1", kind: "image", srcPath: "C:/photos/a.jpg", durationSeconds: -1,
    }));
  });

  await t.test("splits into two stills that preserve total duration", () => {
    const before = timeline(img("a", 6));
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 2.5, rightId: "b" }]);
    assert.equal(after.segments.length, 2);
    assert.equal(segmentDuration(after.segments[0]), 2.5);
    assert.equal(segmentDuration(after.segments[1]), 3.5);
    assert.equal(timelineDuration(after), timelineDuration(before));
    // Both halves must still point at the same file — a split is a timing
    // decision, not a new asset.
    for (const s of after.segments) {
      assert.equal(s.kind === "image" && s.srcPath, "C:/photos/a.jpg");
    }
  });

  // A still has no in/out points to slide, so trim is read as "change how long
  // this is on screen". Rejecting it would force a delete+insert dance to
  // change a number the segment already carries.
  await t.test("trim rewrites duration rather than an in/out window", () => {
    const tl = timeline(img("a", 6));
    const after = applyOps(tl, [{ op: "trim", segmentId: "a", inPoint: 0, outPoint: 2 }]);
    assert.equal(segmentDuration(after.segments[0]), 2);
  });

  await t.test("trim can lengthen a still past its original duration", () => {
    // The whole point of a still: there is no underlying media to run out of.
    const tl = timeline(img("a", 2));
    const after = applyOps(tl, [{ op: "trim", segmentId: "a", outPoint: 30 }]);
    assert.equal(segmentDuration(after.segments[0]), 30);
  });

  await t.test("trim still rejects an inverted window", () => {
    const tl = timeline(img("a", 6));
    assert.throws(
      () => applyOps(tl, [{ op: "trim", segmentId: "a", inPoint: 4, outPoint: 2 }]),
      /must exceed/
    );
  });

  await t.test("an ffmpeg-lane move attaches to a still", () => {
    const tl = timeline(img("a", 5));
    const after = applyOps(tl, [
      { op: "addEffect", effect: { target: "a", type: "ken_burns", at: 0 } },
    ]);
    assert.equal(after.effects.length, 1);
    assert.equal(after.effects[0].type, "ken_burns");
  });

  // Stage effects composite through a page that mounts a <video>. Until it can
  // mount an <img> too, a lower third on a still must fail loudly rather than
  // render nothing — the same discipline lane C was held to.
  await t.test("a stage-lane graphic on a still is rejected, naming the type", () => {
    const tl = timeline(img("a", 5));
    assert.throws(
      () => applyOps(tl, [{ op: "addEffect", effect: { target: "a", type: "lower_third", at: 0 } }]),
      /lower_third/
    );
  });

  await t.test("the same photo used twice renders one chunk", () => {
    // Same file, same duration, different ids — a photo that recurs in a story
    // should not be encoded twice.
    const plan = planTimelineRender(
      timeline(img("a", 3), { ...img("b", 3), srcPath: "C:/photos/a.jpg" }),
      { cacheDir: "C:/cache", preset: PRESET }
    );
    assert.notEqual(plan[0].segmentId, plan[1].segmentId);
    assert.equal(plan[0].cacheKey, plan[1].cacheKey);
  });

  await t.test("two different photos do not", () => {
    const plan = planTimelineRender(timeline(img("a", 3), img("b", 3)), {
      cacheDir: "C:/cache", preset: PRESET,
    });
    assert.notEqual(plan[0].cacheKey, plan[1].cacheKey);
  });

  await t.test("changing only the duration invalidates the chunk", () => {
    const a = planTimelineRender(timeline(img("a", 3)), { cacheDir: "C:/cache", preset: PRESET });
    const b = planTimelineRender(timeline(img("a", 4)), { cacheDir: "C:/cache", preset: PRESET });
    assert.notEqual(a[0].cacheKey, b[0].cacheKey);
  });

  await t.test("changing only the fit invalidates the chunk", () => {
    const a = planTimelineRender(timeline(img("a", 3, { fit: "cover" })), { cacheDir: "C:/cache", preset: PRESET });
    const b = planTimelineRender(timeline(img("a", 3, { fit: "contain" })), { cacheDir: "C:/cache", preset: PRESET });
    assert.notEqual(a[0].cacheKey, b[0].cacheKey);
  });

  await t.test("the plan reports the segment as an image", () => {
    const plan = planTimelineRender(timeline(img("a", 3)), { cacheDir: "C:/cache", preset: PRESET });
    // renderTimeline dispatches on this. Reporting "generated" would send a
    // photo to the browser stage as a scene id that does not exist.
    assert.equal(plan[0].kind, "image");
    assert.equal(plan[0].durationSeconds, 3);
  });
});

test("image framing filters", async (t) => {
  await t.test("cover fills and crops, contain fits and pads", () => {
    assert.match(buildImageFilter("cover", PRESET), /force_original_aspect_ratio=increase/);
    assert.match(buildImageFilter("cover", PRESET), /crop=1080:1920/);
    assert.match(buildImageFilter("contain", PRESET), /force_original_aspect_ratio=decrease/);
    assert.match(buildImageFilter("contain", PRESET), /pad=1080:1920/);
  });

  await t.test("blur-pad builds a blurred backdrop under the whole photo", () => {
    const f = buildImageFilter("blur-pad", PRESET);
    assert.match(f, /split=2\[bg\]\[fg\]/);
    assert.match(f, /boxblur/);
    // The foreground must FIT, never crop — cropping is what blur-pad exists to
    // avoid, so a "decrease" on the fg branch is the load-bearing detail.
    assert.match(f, /\[fg\]scale=1080:1920:force_original_aspect_ratio=decrease/);
    assert.match(f, /overlay=\(W-w\)\/2:\(H-h\)\/2/);
  });

  await t.test("every fit ends canonical", () => {
    for (const fit of ["cover", "contain", "blur-pad"] as const) {
      const f = buildImageFilter(fit, PRESET);
      assert.match(f, /setsar=1/, fit);
      assert.match(f, /fps=30/, fit);
      assert.match(f, /format=yuv420p/, fit);
    }
  });

  // Phone cameras store the sensor frame plus an orientation tag rather than
  // rotating pixels, and ffmpeg does not apply it to stills. Miss this and half
  // a camera roll renders sideways.
  await t.test("EXIF orientation maps to the filter that undoes it", () => {
    assert.equal(exifTransposeFilter(1), null);
    assert.equal(exifTransposeFilter(6), "transpose=1");
    assert.equal(exifTransposeFilter(8), "transpose=2");
    assert.equal(exifTransposeFilter(3), "transpose=1,transpose=1");
    assert.equal(exifTransposeFilter(2), "hflip");
    assert.equal(exifTransposeFilter(0), null);
    assert.equal(exifTransposeFilter(99), null);
  });

  // Order is the whole point: scale and crop reason about width and height, and
  // an un-rotated portrait photo reports them the wrong way round.
  await t.test("the rotation is applied before any scaling", () => {
    for (const fit of ["cover", "contain", "blur-pad"] as const) {
      const f = buildImageFilter(fit, PRESET, 6);
      assert.ok(f.startsWith("transpose=1,"), `${fit}: ${f.slice(0, 40)}`);
      assert.ok(f.indexOf("transpose=1") < f.indexOf("scale="), fit);
    }
  });

  await t.test("an upright photo gets no rotation filter at all", () => {
    assert.equal(buildImageFilter("cover", PRESET, 1), buildImageFilter("cover", PRESET));
  });
});
