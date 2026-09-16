import test from "node:test";
import assert from "node:assert/strict";
import { buildTransitionFilter } from "../services/transitionFilter";

const cut = { type: "cut", duration: 0 };
const dis = (d = 0.5) => ({ type: "dissolve", duration: d });

test("unified transition + split-edit graph", async (t) => {
  // A hard cut is rendered as a ONE-FRAME fade, because the chain is uniformly
  // xfade and ffmpeg mishandles anything shorter than a frame. So a cut costs
  // exactly 1/fps, and the total is short by that much per seam — a real cost,
  // asserted rather than hidden behind a loose tolerance.
  await t.test("each hard cut costs exactly one frame", () => {
    const { totalSeconds } = buildTransitionFilter([3, 3, 3], [cut, cut], [0, 0, 0], 30);
    assert.ok(Math.abs(totalSeconds - (9 - 2 / 30)) < 0.001, String(totalSeconds));
  });

  await t.test("that cost scales with the frame rate, not a fixed guess", () => {
    const at60 = buildTransitionFilter([3, 3, 3], [cut, cut], [0, 0, 0], 60).totalSeconds;
    assert.ok(Math.abs(at60 - (9 - 2 / 60)) < 0.001, String(at60));
  });

  // The exact arithmetic timelineDuration() performs. If these two ever
  // disagree the model lies about the file, which is the bug this replaces.
  await t.test("each dissolve shortens the total by its own length", () => {
    const { totalSeconds } = buildTransitionFilter([3, 3, 3], [dis(0.5), dis(0.5)], [0, 0, 0], 30);
    assert.ok(Math.abs(totalSeconds - 8) < 0.001, String(totalSeconds));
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
    const { filter } = buildTransitionFilter([3, 3, 3], [dis(0.5), dis(0.5)], [0, 0, 0], 30);
    assert.match(filter, /\[1:a\]adelay=2500\|2500/, "second track starts at 3 - 0.5");
    assert.match(filter, /\[2:a\]adelay=5000\|5000/, "third at 3 - 0.5 + 3 - 0.5");
  });

  // A cut costs one frame of picture, so its audio has to move by the same
  // frame. Treating a cut as zero-overlap slipped the audio 1/fps later than
  // its picture on every cut, and the error accumulated down the video.
  await t.test("audio follows the one-frame cut cost too", () => {
    const { filter } = buildTransitionFilter([3, 3, 3], [cut, cut], [0, 0, 0], 30);
    assert.match(filter, /\[1:a\]adelay=2967\|2967/, "second track starts at 3 - 1/30");
    assert.match(filter, /\[2:a\]adelay=5933\|5933/, "third at 3 - 1/30 + 3 - 1/30");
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

  // Without this xfade drops everything before the offset on any input whose
  // PTS does not start at zero — which zoompan, and therefore every ken_burns
  // chunk, produces. Two chunks yielded 79 frames where 146 were expected.
  await t.test("every video input is re-based before it reaches xfade", () => {
    const { filter } = buildTransitionFilter([3, 3, 3], [cut, dis()], [0, 0, 0], 30);
    for (let i = 0; i < 3; i++) {
      assert.ok(
        filter.includes(`[${i}:v]settb=AVTB,setpts=PTS-STARTPTS,fps=30[nv${i}]`),
        `input ${i} not re-based`
      );
    }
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
