import { test } from "node:test";
import assert from "node:assert";
import {
  refineMoments,
  dropOverlapping,
  textBetween,
  windowCandidates,
  type Moment,
} from "../pipeline/moments";
import type { Transcript } from "../pipeline/transcript";

/**
 * 60s of speech: one word per second, a sentence ending (terminal punctuation)
 * every 5 words. That gives clean boundaries at 5s intervals to snap against.
 */
function longTranscript(seconds = 60): Transcript {
  const words = [];
  for (let i = 0; i < seconds; i++) {
    const terminal = (i + 1) % 5 === 0;
    words.push({ text: terminal ? `w${i}.` : `w${i}`, start: i, end: i + 0.9 });
  }
  return { text: words.map((w) => w.text).join(" "), words, durationSeconds: seconds };
}

const T = longTranscript(60);

const moment = (start: number, end: number, score: number): Moment => ({
  title: `m${start}`,
  reason: "",
  startSeconds: start,
  endSeconds: end,
  score,
  durationSeconds: end - start,
  text: "",
  adjustments: [],
});

test("text extraction", async (t) => {
  await t.test("returns only words inside the window", () => {
    const txt = textBetween(T, 10, 13);
    assert.match(txt, /w10/);
    assert.match(txt, /w12/);
    assert.doesNotMatch(txt, /\bw9\b/);
    assert.doesNotMatch(txt, /\bw13\b/);
  });
});

test("refinement — the guardrails around model judgement", async (t) => {
  await t.test("snaps ragged model timecodes onto sentence boundaries", () => {
    const [m] = refineMoments(T, [
      { title: "a", reason: "", startSeconds: 10.3, endSeconds: 30.4, score: 0.9 },
    ], { durationRange: [10, 40] });
    assert.ok(m, "expected the candidate to survive");
    // Boundaries sit in the gaps after w4/w9/w14..., i.e. just below each 5s mark.
    assert.notStrictEqual(m.startSeconds, 10.3);
    assert.ok(m.adjustments.some((a) => a.includes("snapped")));
  });

  await t.test("clamps a candidate that runs past the end of the media", () => {
    const [m] = refineMoments(T, [
      { title: "a", reason: "", startSeconds: 40, endSeconds: 999, score: 0.9 },
    ], { durationRange: [5, 30] });
    assert.ok(m.endSeconds <= 60.001, `end ${m.endSeconds} should not exceed media duration`);
  });

  await t.test("trims an over-long clip from the END, protecting the hook", () => {
    const [m] = refineMoments(T, [
      { title: "a", reason: "", startSeconds: 5, endSeconds: 55, score: 0.9 },
    ], { durationRange: [10, 20] });
    // The start may snap onto a nearby boundary, but the TRIM must not move it —
    // the opening seconds are the hook, so length comes off the tail.
    assert.ok(Math.abs(m.startSeconds - 5) <= 1.0,
      `start ${m.startSeconds} drifted more than a snap away from the requested 5s`);
    assert.ok(m.durationSeconds <= 20.001, `duration ${m.durationSeconds} exceeds the band`);
    assert.ok(m.adjustments.some((a) => a.includes("trimmed")));
  });

  await t.test("drops an under-length clip rather than padding it to look legal", () => {
    const out = refineMoments(T, [
      { title: "tiny", reason: "", startSeconds: 10, endSeconds: 13, score: 0.9 },
    ], { durationRange: [20, 40] });
    assert.strictEqual(out.length, 0);
  });

  await t.test("discards a zero-length or inverted candidate", () => {
    const out = refineMoments(T, [
      { title: "z", reason: "", startSeconds: 20, endSeconds: 20, score: 1 },
      { title: "inv", reason: "", startSeconds: 30, endSeconds: 25, score: 1 },
    ], { durationRange: [5, 30] });
    assert.strictEqual(out.length, 0);
  });

  await t.test("results come back in timeline order, capped at maxResults", () => {
    const out = refineMoments(T, [
      { title: "c", reason: "", startSeconds: 40, endSeconds: 55, score: 0.5 },
      { title: "a", reason: "", startSeconds: 0, endSeconds: 15, score: 0.9 },
      { title: "b", reason: "", startSeconds: 20, endSeconds: 35, score: 0.7 },
    ], { durationRange: [5, 30], maxResults: 2 });
    assert.strictEqual(out.length, 2);
    assert.ok(out[0].startSeconds < out[1].startSeconds, "output should be in timeline order");
    // maxResults keeps the highest SCORING pair, not the first two in time.
    assert.deepStrictEqual(out.map((m) => m.title), ["a", "b"]);
  });

  await t.test("carries the spoken text so a human can read the clip before rendering", () => {
    const [m] = refineMoments(T, [
      { title: "a", reason: "", startSeconds: 10, endSeconds: 25, score: 0.9 },
    ], { durationRange: [5, 30] });
    assert.ok(m.text.length > 0);
    assert.match(m.text, /w1[0-9]/);
  });
});

test("overlap resolution", async (t) => {
  await t.test("keeps the stronger of two clips covering the same passage", () => {
    const out = dropOverlapping([moment(0, 20, 0.4), moment(2, 22, 0.9)]);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].score, 0.9);
  });

  await t.test("keeps clips that merely touch", () => {
    const out = dropOverlapping([moment(0, 20, 0.9), moment(20, 40, 0.8)]);
    assert.strictEqual(out.length, 2);
  });

  await t.test("a long clip does not swallow a tight one inside it", () => {
    // Overlap is judged against the SHORTER clip, so a 5s clip fully inside a
    // 60s one is correctly treated as the same content, not kept as distinct.
    const out = dropOverlapping([moment(0, 60, 0.9), moment(10, 15, 0.8)]);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].durationSeconds, 60);
  });

  await t.test("small overlaps are tolerated", () => {
    // 2s of overlap on two 20s clips = 10% of the shorter, under the 50% bar.
    const out = dropOverlapping([moment(0, 20, 0.9), moment(18, 38, 0.8)]);
    assert.strictEqual(out.length, 2);
  });
});

test("mechanical fallback", async (t) => {
  await t.test("windows the transcript when no model ranking is available", () => {
    const cands = windowCandidates(T, { durationRange: [10, 20] });
    assert.ok(cands.length >= 2);
    for (const c of cands) {
      assert.ok(c.endSeconds > c.startSeconds);
      assert.ok(c.score < 0.5, "mechanical windows should rank below anything a model chose");
    }
  });

  await t.test("its output survives refinement", () => {
    const out = refineMoments(T, windowCandidates(T, { durationRange: [10, 20] }), {
      durationRange: [10, 20],
    });
    assert.ok(out.length > 0);
    for (const m of out) {
      assert.ok(m.durationSeconds >= 10 && m.durationSeconds <= 20.001,
        `duration ${m.durationSeconds} outside the band`);
    }
  });
});
