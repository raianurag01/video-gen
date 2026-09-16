import { test } from "node:test";
import assert from "node:assert";
import { shouldFrameLock } from "../services/renderPresets";

// Regression cover for a bug that produced a 22-second freeze-frame with
// correctly animating overlays on top of it. The chunk had the right duration,
// the right resolution and a plausible file size, and it rendered THREE TIMES
// FASTER than a correct one because no seeking ever happened. Nothing in the
// pipeline noticed; only frame-by-frame comparison against the source did.
test("frame lock is mandatory whenever a source clip is composited", async (t) => {
  await t.test("source composite forces it, whatever the env says", () => {
    assert.strictEqual(shouldFrameLock({ envFlag: undefined, hasSourceComposite: true }), true);
    assert.strictEqual(shouldFrameLock({ envFlag: "0", hasSourceComposite: true }), true);
    assert.strictEqual(shouldFrameLock({ envFlag: "", hasSourceComposite: true }), true);
  });

  await t.test("generated-only scenes frame-lock by default", () => {
    assert.strictEqual(shouldFrameLock({ envFlag: undefined, hasSourceComposite: false }), true);
    assert.strictEqual(shouldFrameLock({ envFlag: "1", hasSourceComposite: false }), true);
  });

  // The only remaining way back to recordVideo, kept for a side-by-side
  // comparison window and scheduled for removal with the legacy path.
  await t.test("STAGE_FRAME_LOCK=0 opts a generated-only scene back out", () => {
    assert.strictEqual(shouldFrameLock({ envFlag: "0", hasSourceComposite: false }), false);
  });
});
