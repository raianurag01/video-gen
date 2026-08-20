import { test } from "node:test";
import assert from "node:assert";
import { shouldFrameLock } from "../services/videoRenderer";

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

  await t.test("generated-only scenes still honour the opt-in flag", () => {
    assert.strictEqual(shouldFrameLock({ envFlag: "1", hasSourceComposite: false }), true);
    assert.strictEqual(shouldFrameLock({ envFlag: undefined, hasSourceComposite: false }), false);
    assert.strictEqual(shouldFrameLock({ envFlag: "0", hasSourceComposite: false }), false);
  });
});
