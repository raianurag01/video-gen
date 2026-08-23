import { test } from "node:test";
import assert from "node:assert";
import {
  applyOps,
  insertAtOps,
  absoluteStartOf,
  findSegmentAt,
  segmentDuration,
  timelineDuration,
  TimelineOpError,
  TimelineSchema,
  OpSchema,
  type Timeline,
  type Segment,
} from "../pipeline/timeline";

const src = (id: string, inP: number, outP: number, srcDuration?: number): Segment => ({
  kind: "source",
  id,
  srcPath: "C:/media/interview.mp4",
  inPoint: inP,
  outPoint: outP,
  audioOffset: 0,
  ...(srcDuration !== undefined ? { srcDuration } : {}),
});

const gen = (id: string, sceneId: number, dur: number): Segment => ({
  kind: "generated",
  id,
  sceneId,
  stage: "typography.html",
  durationSeconds: dur,
  audioOffset: 0,
});

const tl = (...segments: Segment[]): Timeline => ({ version: 1, segments, effects: [], transitions: [] });

test("timeline geometry", async (t) => {
  await t.test("durations come from the right field per segment kind", () => {
    assert.strictEqual(segmentDuration(src("a", 10, 25)), 15);
    assert.strictEqual(segmentDuration(gen("b", 1, 4.5)), 4.5);
    assert.strictEqual(timelineDuration(tl(src("a", 10, 25), gen("b", 1, 4.5))), 19.5);
  });

  await t.test("absolute start accumulates preceding segments", () => {
    const t0 = tl(gen("a", 1, 3), gen("b", 2, 5), gen("c", 3, 2));
    assert.strictEqual(absoluteStartOf(t0, "a"), 0);
    assert.strictEqual(absoluteStartOf(t0, "b"), 3);
    assert.strictEqual(absoluteStartOf(t0, "c"), 8);
    assert.strictEqual(absoluteStartOf(t0, "nope"), -1);
  });

  await t.test("playhead lookup resolves a boundary to the later segment", () => {
    const t0 = tl(gen("a", 1, 3), gen("b", 2, 5));
    assert.strictEqual(findSegmentAt(t0, 0)?.segment.id, "a");
    assert.strictEqual(findSegmentAt(t0, 2.9)?.segment.id, "a");
    assert.strictEqual(findSegmentAt(t0, 3)?.segment.id, "b");
    assert.strictEqual(findSegmentAt(t0, 3.5)?.offsetInSegment, 0.5);
    assert.strictEqual(findSegmentAt(t0, 99), null);
    assert.strictEqual(findSegmentAt(t0, -1), null);
  });
});

test("split", async (t) => {
  await t.test("source split moves the cut in source-time, preserving total duration", () => {
    const before = tl(src("a", 10, 40, 300));
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 12 }]);
    assert.strictEqual(after.segments.length, 2);
    const [l, r] = after.segments;
    assert.deepStrictEqual([l.kind === "source" && l.inPoint, l.kind === "source" && l.outPoint], [10, 22]);
    assert.deepStrictEqual([r.kind === "source" && r.inPoint, r.kind === "source" && r.outPoint], [22, 40]);
    assert.strictEqual(timelineDuration(after), timelineDuration(before));
  });

  await t.test("generated split divides the duration", () => {
    const after = applyOps(tl(gen("a", 1, 10)), [{ op: "split", segmentId: "a", at: 4 }]);
    assert.deepStrictEqual(after.segments.map(segmentDuration), [4, 6]);
  });

  await t.test("the back half never inherits the head's A/V offset", () => {
    const before: Timeline = { version: 1, segments: [{ ...gen("a", 1, 10), audioOffset: -0.5 }], effects: [], transitions: [] };
    const after = applyOps(before, [{ op: "split", segmentId: "a", at: 4 }]);
    assert.strictEqual(after.segments[0].audioOffset, -0.5);
    assert.strictEqual(after.segments[1].audioOffset, 0);
  });

  await t.test("rejects a split on a boundary or outside the segment", () => {
    const t0 = tl(gen("a", 1, 10));
    for (const at of [0, 10, 11, -2]) {
      assert.throws(() => applyOps(t0, [{ op: "split", segmentId: "a", at }]), TimelineOpError);
    }
  });
});

test("insert", async (t) => {
  await t.test("insert with after=null lands at the head", () => {
    const after = applyOps(tl(gen("a", 1, 5)), [
      { op: "insert", segment: gen("new", 9, 2), after: null },
    ]);
    assert.deepStrictEqual(after.segments.map((s) => s.id), ["new", "a"]);
  });

  await t.test("generates an id when one is not supplied", () => {
    const after = applyOps(tl(gen("a", 1, 5)), [
      { op: "insert", segment: { kind: "generated", sceneId: 9, stage: "s.html", durationSeconds: 2, audioOffset: 0 }, after: "a" },
    ]);
    assert.strictEqual(after.segments.length, 2);
    assert.ok(after.segments[1].id.length > 0);
  });

  await t.test("rejects a duplicate id, a missing anchor, and a zero-length source", () => {
    const t0 = tl(gen("a", 1, 5));
    assert.throws(() => applyOps(t0, [{ op: "insert", segment: gen("a", 2, 1), after: "a" }]), TimelineOpError);
    assert.throws(() => applyOps(t0, [{ op: "insert", segment: gen("b", 2, 1), after: "ghost" }]), TimelineOpError);
    assert.throws(() => applyOps(t0, [{ op: "insert", segment: src("b", 5, 5), after: "a" }]), TimelineOpError);
  });
});

test("insertAtOps — the agent-facing entry point", async (t) => {
  const base = tl(src("a", 0, 42, 180), src("b", 42, 180, 180));

  await t.test("inserting mid-segment splits it and splices between the halves", () => {
    const clip = gen("clip", 99, 5);
    const after = applyOps(base, insertAtOps(base, 20, clip));
    assert.strictEqual(after.segments.length, 4);
    assert.strictEqual(after.segments[1].id, "clip");
    // The inserted clip lengthens the timeline by exactly its own duration.
    assert.strictEqual(timelineDuration(after), timelineDuration(base) + 5);
    // Everything before the insert is untouched.
    assert.strictEqual(absoluteStartOf(after, "clip"), 20);
  });

  await t.test("inserting exactly on a boundary does not create a zero-length segment", () => {
    const ops = insertAtOps(base, 42, gen("clip", 99, 5));
    assert.strictEqual(ops.length, 1);
    const after = applyOps(base, ops);
    assert.ok(after.segments.every((s) => segmentDuration(s) > 0));
    assert.strictEqual(absoluteStartOf(after, "clip"), 42);
  });

  await t.test("inserting at or past the end appends", () => {
    const after = applyOps(base, insertAtOps(base, timelineDuration(base), gen("tail", 99, 3)));
    assert.strictEqual(after.segments[after.segments.length - 1].id, "tail");
  });

  await t.test("inserting into an empty timeline works", () => {
    const empty = tl();
    const after = applyOps(empty, insertAtOps(empty, 0, gen("only", 1, 4)));
    assert.deepStrictEqual(after.segments.map((s) => s.id), ["only"]);
  });
});

test("delete / trim / reorder / audio offset", async (t) => {
  await t.test("deleting a segment cascades to its effects but spares others", () => {
    const before: Timeline = {
      version: 1,
      segments: [gen("a", 1, 5), gen("b", 2, 5)],
      effects: [
        { id: "e1", target: "a", type: "zoom_punch", at: 0, easing: "ease-out", params: {} },
        { id: "e2", target: "b", type: "desaturate", at: 0, easing: "ease-out", params: {} },
      ],
      transitions: [],
    };
    const after = applyOps(before, [{ op: "delete", segmentId: "a" }]);
    assert.deepStrictEqual(after.effects.map((e) => e.id), ["e2"]);
  });

  await t.test("trim respects the underlying source duration", () => {
    const t0 = tl(src("a", 0, 30, 60));
    assert.strictEqual(
      applyOps(t0, [{ op: "trim", segmentId: "a", outPoint: 50 }]).segments[0].kind === "source"
        ? (applyOps(t0, [{ op: "trim", segmentId: "a", outPoint: 50 }]).segments[0] as any).outPoint
        : null,
      50
    );
    assert.throws(() => applyOps(t0, [{ op: "trim", segmentId: "a", outPoint: 61 }]), TimelineOpError);
    assert.throws(() => applyOps(t0, [{ op: "trim", segmentId: "a", inPoint: 30, outPoint: 20 }]), TimelineOpError);
  });

  await t.test("generated segments cannot be trimmed", () => {
    assert.throws(
      () => applyOps(tl(gen("a", 1, 5)), [{ op: "trim", segmentId: "a", outPoint: 3 }]),
      TimelineOpError
    );
  });

  await t.test("reorder moves a segment and rejects an out-of-range index", () => {
    const t0 = tl(gen("a", 1, 1), gen("b", 2, 1), gen("c", 3, 1));
    const after = applyOps(t0, [{ op: "reorder", segmentId: "c", toIndex: 0 }]);
    assert.deepStrictEqual(after.segments.map((s) => s.id), ["c", "a", "b"]);
    assert.throws(() => applyOps(t0, [{ op: "reorder", segmentId: "a", toIndex: 3 }]), TimelineOpError);
  });

  await t.test("A/V offset accepts a J-cut and rejects one wider than the segment", () => {
    const t0 = tl(gen("a", 1, 5));
    assert.strictEqual(
      applyOps(t0, [{ op: "setAudioOffset", segmentId: "a", audioOffset: -0.5 }]).segments[0].audioOffset,
      -0.5
    );
    assert.throws(
      () => applyOps(t0, [{ op: "setAudioOffset", segmentId: "a", audioOffset: 6 }]),
      TimelineOpError
    );
  });
});

test("effects", async (t) => {
  await t.test("addEffect requires an existing target and an in-range start", () => {
    const t0 = tl(gen("a", 1, 5));
    const after = applyOps(t0, [
      { op: "addEffect", effect: { target: "a", type: "zoom_punch", at: 1, params: {} } },
    ]);
    assert.strictEqual(after.effects.length, 1);
    assert.ok(after.effects[0].id.length > 0);
    assert.throws(
      () => applyOps(t0, [{ op: "addEffect", effect: { target: "ghost", type: "x", at: 0, params: {} } }]),
      TimelineOpError
    );
    assert.throws(
      () => applyOps(t0, [{ op: "addEffect", effect: { target: "a", type: "x", at: 9, params: {} } }]),
      TimelineOpError
    );
  });

  await t.test("removeEffect fails loudly on an unknown id", () => {
    assert.throws(
      () => applyOps(tl(gen("a", 1, 5)), [{ op: "removeEffect", effectId: "ghost" }]),
      TimelineOpError
    );
  });
});

test("reducer contract", async (t) => {
  await t.test("the input timeline is never mutated", () => {
    const before = tl(gen("a", 1, 10));
    const snapshot = JSON.stringify(before);
    applyOps(before, [{ op: "split", segmentId: "a", at: 4 }]);
    assert.strictEqual(JSON.stringify(before), snapshot);
  });

  await t.test("a failing op rejects the whole batch, leaving no partial edit", () => {
    const before = tl(gen("a", 1, 10));
    assert.throws(() =>
      applyOps(before, [
        { op: "split", segmentId: "a", at: 4 },
        { op: "delete", segmentId: "ghost" },
      ])
    );
    assert.strictEqual(before.segments.length, 1);
  });

  await t.test("the error names the op that failed, so an agent can repair it", () => {
    try {
      applyOps(tl(gen("a", 1, 10)), [
        { op: "split", segmentId: "a", at: 4 },
        { op: "trim", segmentId: "ghost", outPoint: 1 },
      ]);
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(err instanceof TimelineOpError);
      assert.strictEqual(err.opIndex, 1);
      assert.match(err.message, /op\[1\] trim/);
    }
  });
});

test("schemas validate untrusted input", async (t) => {
  await t.test("a model-shaped op payload parses", () => {
    const parsed = OpSchema.parse({ op: "split", segmentId: "a", at: 12.5 });
    assert.strictEqual(parsed.op, "split");
  });

  await t.test("a malformed op is rejected rather than silently coerced", () => {
    assert.throws(() => OpSchema.parse({ op: "teleport", segmentId: "a" }));
    assert.throws(() => OpSchema.parse({ op: "split", segmentId: "a" }));
  });

  await t.test("timeline defaults fill in for a minimal document", () => {
    const parsed = TimelineSchema.parse({ segments: [], effects: [] });
    assert.strictEqual(parsed.version, 1);
  });
});
