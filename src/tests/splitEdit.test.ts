import { test } from "node:test";
import assert from "node:assert";
import { buildSplitEditFilter } from "../services/videoRenderer";

/** Pull the adelay start (ms) for input i out of a generated graph. */
function delayOf(filter: string, i: number): number {
  const marker = `[${i}:a]adelay=`;
  const idx = filter.indexOf(marker);
  assert.ok(idx !== -1, `no adelay found for input ${i} in:
${filter}`);
  const rest = filter.slice(idx + marker.length);
  return Number(rest.slice(0, rest.indexOf("|")));
}

test("split-edit filter graph", async (t) => {
  await t.test("with no offsets, audio starts exactly where its video does", () => {
    const { filter, totalSeconds } = buildSplitEditFilter([2, 3, 1.5], [0, 0, 0]);
    assert.strictEqual(delayOf(filter, 0), 0);
    assert.strictEqual(delayOf(filter, 1), 2000);
    assert.strictEqual(delayOf(filter, 2), 5000);
    assert.strictEqual(totalSeconds, 6.5);
  });

  await t.test("a J-cut pulls the next segment's audio EARLIER than its picture", () => {
    // Segment 1's picture starts at 2.0s; its audio should arrive at 1.4s.
    const { filter } = buildSplitEditFilter([2, 3], [0, -0.6]);
    assert.strictEqual(delayOf(filter, 1), 1400);
  });

  await t.test("an L-cut pushes the next segment's audio LATER than its picture", () => {
    const { filter } = buildSplitEditFilter([2, 3], [0, 0.5]);
    assert.strictEqual(delayOf(filter, 1), 2500);
  });

  await t.test("a negative offset on the first segment clamps at zero", () => {
    // There is no audio before the film starts; clamping beats shifting
    // everything else forward to accommodate it.
    const { filter } = buildSplitEditFilter([2, 3], [-1.5, 0]);
    assert.strictEqual(delayOf(filter, 0), 0);
    assert.strictEqual(delayOf(filter, 1), 2000, "later segments must not be dragged along");
  });

  await t.test("offsets never change the video timeline", () => {
    const plain = buildSplitEditFilter([2, 3, 4], [0, 0, 0]);
    const split = buildSplitEditFilter([2, 3, 4], [0, -0.6, 0.4]);
    assert.strictEqual(plain.totalSeconds, split.totalSeconds);
    const videoOf = (f: string) => f.split(";")[0];
    assert.strictEqual(videoOf(plain.filter), videoOf(split.filter));
  });

  await t.test("mixing does not normalise, because overlap is the point", () => {
    // normalize=1 would duck both tracks wherever they overlap — i.e. exactly
    // at the split edit — turning the effect into a volume dip.
    const { filter } = buildSplitEditFilter([2, 2], [0, -0.5]);
    assert.match(filter, /amix=inputs=2:normalize=0/);
    assert.match(filter, /alimiter/, "a limiter should catch the summed peaks instead");
  });

  await t.test("every input contributes exactly one audio branch", () => {
    const { filter } = buildSplitEditFilter([1, 1, 1, 1], [0, -0.2, 0.3, 0]);
    for (let i = 0; i < 4; i++) assert.ok(filter.includes(`[${i}:a]adelay=`), `input ${i} missing`);
    assert.match(filter, /amix=inputs=4/);
  });

  await t.test("a single segment still produces a valid graph", () => {
    const { filter, totalSeconds } = buildSplitEditFilter([5], [0]);
    assert.match(filter, /concat=n=1:v=1:a=0\[vout\]/);
    assert.match(filter, /amix=inputs=1/);
    assert.strictEqual(totalSeconds, 5);
  });

  await t.test("a missing offset is treated as zero, not NaN", () => {
    const { filter } = buildSplitEditFilter([2, 2], []);
    assert.strictEqual(delayOf(filter, 0), 0);
    assert.strictEqual(delayOf(filter, 1), 2000);
  });
});
