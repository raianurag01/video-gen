import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeMeta, ScriptSchema, SceneRow } from "../agents/scriptWriter";

// ── Helpers ────────────────────────────────────────────────────────────────

function words(n: number): string {
  // Each token is a distinct lowercase word; avoids multi-space / empty-token pitfalls.
  return Array.from({ length: n }, (_, i) => `word${i + 1}`).join(" ");
}

function makeScene(overrides: Partial<SceneRow> & { text: string; pauseAfter?: number }): SceneRow {
  return {
    sceneId: 1,
    visual: {
      timestamp:  0,
      action:     "Camera pushes in on the subject",
      asset:      "b-roll-01.mp4",
      transition: "cut",
    },
    audio: {
      timestamp:  0,
      text:       overrides.text,
      emphasis:   [],
      pauseAfter: overrides.pauseAfter ?? 0,
    },
    speakerId:   "host_A",
    voicePreset: "guide_energetic",
  };
}

// ── Test Suite ─────────────────────────────────────────────────────────────

describe("computeMeta — timing math", () => {

  // ── 1. Baseline Calculation Accuracy ──────────────────────────────────
  it("70 words at 140 WPM yields speechSeconds === 30.0 before pauses", () => {
    const scene  = makeScene({ text: words(70), pauseAfter: 0 });
    const meta   = computeMeta([scene], 140);

    assert.equal(meta.wordCount,     70,   "wordCount mismatch");
    assert.equal(meta.targetWpm,     140,  "targetWpm mismatch");
    assert.equal(meta.speechSeconds, 30.0, "speechSeconds must be exactly 30.0 for 70w@140wpm");
    assert.equal(meta.pauseSeconds,  0,    "pauseSeconds must be 0 with no pauses");
    assert.equal(meta.totalSeconds,  30.0, "totalSeconds must equal speechSeconds when pauseSeconds=0");
  });

  // ── 2. Pacing Scale Shifts ────────────────────────────────────────────
  it("70 words at 160 WPM (Kallaway action) yields correct faster duration", () => {
    // (70 / 160) * 60 = 26.25 → Math.round(26.25 * 10) / 10 = 26.3
    const scene  = makeScene({ text: words(70), pauseAfter: 0 });
    const meta   = computeMeta([scene], 160);

    assert.equal(meta.wordCount,     70,   "wordCount mismatch");
    assert.equal(meta.targetWpm,     160,  "targetWpm mismatch");
    assert.equal(meta.speechSeconds, 26.3, "speechSeconds must be 26.3 for 70w@160wpm");
    assert.equal(meta.totalSeconds,  26.3, "totalSeconds must equal speechSeconds when no pauses");

    // Must be strictly shorter than the 140 WPM baseline
    assert.ok(meta.speechSeconds < 30.0, "160 WPM must produce shorter duration than 140 WPM");
  });

  it("pause buffering adds correctly to totalSeconds", () => {
    // Two scenes: 35 words each at 140 WPM = 15 s speech each, 30 s total speech
    // Pause after scene 1 = 0.5 s, scene 2 = 0.5 s → pauseSeconds = 1.0 s
    const s1 = makeScene({ text: words(35), pauseAfter: 0.5 });
    const s2 = makeScene({ text: words(35), pauseAfter: 0.5 });
    const meta = computeMeta([s1, s2], 140);

    assert.equal(meta.wordCount,     70,   "combined wordCount must be 70");
    assert.equal(meta.speechSeconds, 30.0, "combined speechSeconds must be 30.0");
    assert.equal(meta.pauseSeconds,  1.0,  "pauseSeconds must sum to 1.0");
    assert.equal(meta.totalSeconds,  31.0, "totalSeconds must be speechSeconds + pauseSeconds");
  });

  // ── 3. Matrix Override Persistence ───────────────────────────────────
  it("computeMeta output passes ScriptSchema validation and overwrites stale model values", () => {
    const scene = makeScene({ text: words(70), pauseAfter: 0.5 });
    const fresh = computeMeta([scene], 140);

    // Build a script object that initially carries deliberately wrong meta values
    // (simulating a stale model response) then overwrite with the correct computation.
    const staleScript = {
      variantId: "variant_1_suspense",
      framework: "Parveen Kumar",
      scenes: [scene],
      meta: {
        wordCount:     999,   // stale
        targetWpm:     999,   // stale
        speechSeconds: 999,   // stale
        pauseSeconds:  999,   // stale
        totalSeconds:  999,   // stale
      },
    };

    // Apply the override — same pattern used by generateOne / reviseScript
    const corrected = ScriptSchema.parse({ ...staleScript, meta: fresh });

    assert.equal(corrected.meta.wordCount,     70,    "override: wordCount");
    assert.equal(corrected.meta.targetWpm,     140,   "override: targetWpm");
    assert.equal(corrected.meta.speechSeconds, 30.0,  "override: speechSeconds");
    assert.equal(corrected.meta.pauseSeconds,  0.5,   "override: pauseSeconds");
    assert.equal(corrected.meta.totalSeconds,  30.5,  "override: totalSeconds");

    // Confirm Zod accepted the corrected object without throwing
    assert.equal(corrected.variantId, "variant_1_suspense", "variantId must survive parse");
    assert.equal(corrected.scenes.length, 1, "scene array must survive parse");
  });

  it("wordCount splits on multiple spaces correctly", () => {
    // Edge case: extra whitespace between words must not inflate the count
    const scene = makeScene({ text: "one  two   three", pauseAfter: 0 });
    const meta  = computeMeta([scene], 140);
    assert.equal(meta.wordCount, 3, "multiple spaces must not produce phantom word tokens");
  });

  it("multi-scene wordCount aggregates all audio text across rows", () => {
    const s1 = makeScene({ text: words(30), pauseAfter: 0 });
    const s2 = makeScene({ text: words(20), pauseAfter: 0 });
    const s3 = makeScene({ text: words(20), pauseAfter: 0 });
    const meta = computeMeta([s1, s2, s3], 140);
    assert.equal(meta.wordCount, 70, "wordCount must sum all scene audio texts");
  });
});
