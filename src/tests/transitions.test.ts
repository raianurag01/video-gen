import test from "node:test";
import assert from "node:assert/strict";
import {
  TimelineSchema,
  applyOps,
  rawSegmentDuration,
  timelineDuration,
  transitionInto,
  transitionOverlap,
  type Op,
  type Timeline,
} from "../pipeline/timeline";

const img = (id: string, durationSeconds: number) => ({
  id, kind: "image" as const, srcPath: `C:/p/${id}.jpg`,
  durationSeconds, audioOffset: 0, fit: "blur-pad" as const,
});

const tl = (...ids: Array<[string, number]>): Timeline =>
  TimelineSchema.parse({ segments: ids.map(([id, d]) => img(id, d)), effects: [], transitions: [] });

const dissolve = (from: string, duration = 0.5): Op =>
  ({ op: "setTransition", from, type: "dissolve", duration });

test("transition arithmetic", async (t) => {
  // The bug this exists to fix, measured on a real render before the model had
  // transitions: 6.02s of segments produced a 5.06s file once two half-second
  // dissolves were applied, and nothing in the timeline accounted for it.
  await t.test("a crossfade shortens the timeline by its blend length", () => {
    const before = tl(["a", 3], ["b", 3], ["c", 3]);
    assert.equal(timelineDuration(before), 9);

    const after = applyOps(before, [dissolve("a"), dissolve("b")]);
    assert.equal(rawSegmentDuration(after), 9, "the parts are unchanged");
    assert.equal(timelineDuration(after), 8, "two 0.5s blends consume one second");
  });

  await t.test("a plain cut consumes nothing, whatever duration it carries", () => {
    const after = applyOps(tl(["a", 3], ["b", 3]), [
      { op: "setTransition", from: "a", type: "cut", duration: 2 },
    ]);
    assert.equal(transitionOverlap(after.transitions[0]), 0);
    assert.equal(timelineDuration(after), 6);
  });

  await t.test("duration can never go negative", () => {
    const t0 = tl(["a", 1], ["b", 1]);
    const forced: Timeline = {
      ...t0,
      transitions: [{ id: "x", from: "a", to: "b", type: "dissolve", duration: 99 }],
    };
    assert.equal(timelineDuration(forced), 0);
  });
});

test("setting a transition", async (t) => {
  await t.test("derives `to` from adjacency rather than trusting a caller", () => {
    const after = applyOps(tl(["a", 3], ["b", 3]), [dissolve("a")]);
    assert.equal(after.transitions.length, 1);
    assert.equal(after.transitions[0].from, "a");
    assert.equal(after.transitions[0].to, "b");
  });

  // A seam after the last segment does not exist. Allowing one would subtract
  // overlap from a boundary that is not there, shifting every later timecode.
  await t.test("the last segment cannot carry one", () => {
    assert.throws(() => applyOps(tl(["a", 3], ["b", 3]), [dissolve("b")]), /no seam after it/);
  });

  await t.test("an unknown segment is rejected", () => {
    assert.throws(() => applyOps(tl(["a", 3]), [dissolve("zzz")]), /no segment 'zzz'/);
  });

  // A blend longer than the clip consumes it entirely and the arithmetic goes
  // negative — so the bound is on the SHORTER of the two sides.
  await t.test("a blend longer than 40% of the shorter side is rejected", () => {
    assert.throws(
      () => applyOps(tl(["a", 10], ["b", 1]), [dissolve("a", 2)]),
      /exceeds 40%/
    );
    assert.doesNotThrow(() => applyOps(tl(["a", 10], ["b", 1]), [dissolve("a", 0.4)]));
  });

  await t.test("setting twice replaces rather than stacking", () => {
    const after = applyOps(tl(["a", 3], ["b", 3]), [
      dissolve("a", 0.5),
      { op: "setTransition", from: "a", type: "wipe", duration: 0.3 },
    ]);
    assert.equal(after.transitions.length, 1);
    assert.equal(after.transitions[0].type, "wipe");
    assert.equal(after.transitions[0].duration, 0.3);
  });

  await t.test("removing one that is not there is an error, not a silent no-op", () => {
    assert.throws(() => applyOps(tl(["a", 3], ["b", 3]), [{ op: "removeTransition", from: "a" }]), /no transition/);
  });
});

// A transition names two segments, so anything that changes adjacency can leave
// it describing a seam that no longer exists. This is the same class of bug
// `split` once had with effects, with a wider blast radius.
test("adjacency is kept honest", async (t) => {
  await t.test("deleting the incoming side re-points the transition", () => {
    const after = applyOps(tl(["a", 3], ["b", 3], ["c", 3]), [
      dissolve("a"),
      { op: "delete", segmentId: "b" },
    ]);
    assert.equal(after.transitions.length, 1);
    assert.equal(after.transitions[0].to, "c", "should now blend into c");
    assert.equal(timelineDuration(after), 5.5);
  });

  await t.test("deleting the outgoing side drops the transition", () => {
    const after = applyOps(tl(["a", 3], ["b", 3], ["c", 3]), [
      dissolve("a"),
      { op: "delete", segmentId: "a" },
    ]);
    assert.equal(after.transitions.length, 0);
    assert.equal(timelineDuration(after), 6);
  });

  await t.test("a transition follows its segment through a reorder", () => {
    const after = applyOps(tl(["a", 3], ["b", 3], ["c", 3]), [
      dissolve("a"),
      { op: "reorder", segmentId: "a", toIndex: 1 },
    ]);
    // a now sits between b and c, so its transition blends a -> c.
    assert.equal(after.transitions[0].from, "a");
    assert.equal(after.transitions[0].to, "c");
  });

  await t.test("moving a segment to last drops its transition", () => {
    const after = applyOps(tl(["a", 3], ["b", 3], ["c", 3]), [
      dissolve("a"),
      { op: "reorder", segmentId: "a", toIndex: 2 },
    ]);
    assert.equal(after.transitions.length, 0, "nothing follows a any more");
  });

  await t.test("inserting into a seam re-points the transition at the newcomer", () => {
    const after = applyOps(tl(["a", 3], ["b", 3]), [
      dissolve("a"),
      { op: "insert", after: "a", segment: img("mid", 2) },
    ]);
    assert.equal(after.transitions[0].to, "mid");
  });

  // The default-id case is the nastier one: the head keeps the original id, so
  // the transition survives normalisation while now describing the internal
  // seam the split just created.
  await t.test("a split that keeps the original id still moves the transition", () => {
    const after = applyOps(tl(["a", 4], ["b", 3]), [
      dissolve("a"),
      { op: "split", segmentId: "a", at: 2, rightId: "tail" },
    ]);
    assert.equal(after.transitions.length, 1);
    assert.equal(after.transitions[0].from, "tail");
    assert.equal(after.transitions[0].to, "b");
  });

  await t.test("splitting the outgoing side moves the transition to the tail", () => {
    const after = applyOps(tl(["a", 4], ["b", 3]), [
      dissolve("a"),
      { op: "split", segmentId: "a", at: 2, leftId: "a1", rightId: "a2" },
    ]);
    // The seam was after "a", so after the split it belongs after the TAIL.
    // Leaving it on the head would blend a clip into its own second half; and
    // when leftId renames the head, matching on id alone drops it entirely.
    assert.equal(after.transitions.length, 1);
    assert.equal(after.transitions[0].from, "a2");
    assert.equal(after.transitions[0].to, "b");
  });

  await t.test("one seam can never hold two transitions", () => {
    const after = applyOps(tl(["a", 3], ["b", 3]), [dissolve("a"), dissolve("a")]);
    assert.equal(after.transitions.length, 1);
  });

  await t.test("transitions survive an unrelated op", () => {
    const after = applyOps(tl(["a", 3], ["b", 3]), [
      dissolve("a"),
      { op: "addEffect", effect: { target: "b", type: "ken_burns", at: 0 } },
    ]);
    // clone() has to copy them across or every op silently erases them.
    assert.equal(after.transitions.length, 1);
    assert.equal(transitionInto(after, "b")?.type, "dissolve");
  });

  await t.test("the input timeline is never mutated", () => {
    const before = tl(["a", 3], ["b", 3]);
    applyOps(before, [dissolve("a")]);
    assert.equal(before.transitions.length, 0);
  });
});
