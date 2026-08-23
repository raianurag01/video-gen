import test from "node:test";
import assert from "node:assert/strict";
import { buildTransitionFilter } from "../services/videoRenderer";

const cut = { type: "cut", duration: 0 };
const dis = (d = 0.5) => ({ type: "dissolve", duration: d });

test("unified transition + split-edit graph", async (t) => {
  await t.test("all hard cuts preserve total duration", () => {
    const { totalSeconds } = buildTransitionFilter([3, 3, 3], [cut, cut], [0, 0, 0]);
    // Three 1ms joining frames is the only loss, and it is inaudible/invisible.
    assert.ok(Math.abs(totalSeconds - 9) < 0.01, String(totalSeconds));
  });

  // The exact arithmetic timelineDuration() performs. If these two ever
  // disagree the model lies about the file, which is the bug this replaces.
  await t.test("each dissolve shortens the total by its own length", () => {
    const { totalSeconds } = buildTransitionFilter([3, 3, 3], [dis(0.5), dis(0.5)], [0, 0, 0]);
    assert.ok(Math.abs(totalSeconds - 8) < 0.01, String(totalSeconds));
  });

  // The headline fix: these were mutually exclusive, and the dissolve lost.
  await t.test("a J-cut and a dissolve both survive in one graph", () => {
    const { filter } = buildTransitionFilter([3, 3], [dis(0.5)], [0, -0.4]);
    assert.match(filter, /xfade=transition=dissolve/, "the dissolve must be rendered");
    assert.match(filter, /adelay=2100\|2100/, "the J-cut audio must lead by 0.4s");
  });

  // Audio starts are measured on the OVERLAPPED timeline. Using raw segment
  // starts would put every track after the first dissolve late by the
  // accumulated blend — drift that grows through the video.
  await t.test("audio starts account for accumulated overlap", () => {
    const { filter } = buildTransitionFilter([3, 3, 3], [dis(0.5), dis(0.5)], [0, 0, 0]);
    assert.match(filter, /\[1:a\]adelay=2500\|2500/, "second track starts at 3 - 0.5");
    assert.match(filter, /\[2:a\]adelay=5000\|5000/, "third at 3 - 0.5 + 3 - 0.5");
  });

  await t.test("a blend is capped at 40% of the shorter neighbour", () => {
    // 2s requested against a 1s clip would consume it whole.
    const { totalSeconds } = buildTransitionFilter([10, 1], [dis(2)], [0, 0]);
    assert.ok(Math.abs(totalSeconds - 10.6) < 0.01, String(totalSeconds));
  });

  await t.test("wipe and fade_black map to real xfade names", () => {
    assert.match(buildTransitionFilter([3, 3], [{ type: "wipe", duration: 0.5 }], [0, 0]).filter, /transition=wiperight/);
    assert.match(buildTransitionFilter([3, 3], [{ type: "fade_black", duration: 0.5 }], [0, 0]).filter, /transition=fadeblack/);
  });

  await t.test("the graph always exposes vout and aout", () => {
    const { filter } = buildTransitionFilter([3, 3, 3], [dis(), cut], [0, 0, 0]);
    assert.match(filter, /\[vout\]/);
    assert.match(filter, /\[aout\]/);
  });

  // Normalising attenuates wherever tracks overlap, and overlap at the seam is
  // exactly what a crossfade and a split edit both are.
  await t.test("the mix never normalises", () => {
    assert.match(buildTransitionFilter([3, 3], [dis()], [0, 0]).filter, /amix=inputs=2:normalize=0/);
    assert.match(buildTransitionFilter([3, 3], [dis()], [0, 0]).filter, /alimiter/);
  });

  await t.test("a single segment needs no xfade at all", () => {
    const { filter, totalSeconds } = buildTransitionFilter([4], [], [0]);
    assert.equal(totalSeconds, 4);
    assert.doesNotMatch(filter, /xfade/);
  });

  await t.test("a negative audio offset on the first segment clamps to zero", () => {
    // There is no audio before t=0 to pull from.
    assert.match(buildTransitionFilter([3, 3], [cut], [-1, 0]).filter, /\[0:a\]adelay=0\|0/);
  });
});
