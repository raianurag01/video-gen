import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { CheckpointManager } from "../pipeline/checkpoint";

describe("Checkpoint Tests", () => {
  const testDir = path.resolve("output/.test-checkpoint");

  function cleanup() {
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  }

  it("creates a new manifest for a fresh job", () => {
    cleanup();
    const cp = new CheckpointManager("test-job", testDir);
    assert.ok(!cp.isStepComplete("firefly_assets"), "fresh step should not be complete");
    cleanup();
  });

  it("marks a step as complete and persists to disk", () => {
    cleanup();
    const cp = new CheckpointManager("test-job", testDir);
    cp.completeStep("firefly_assets", [
      { layer: "bg_image", path: "/tmp/bg.png", creditsCost: 1 },
    ]);
    assert.ok(cp.isStepComplete("firefly_assets"));

    // Verify persistence by creating a new instance
    const cp2 = new CheckpointManager("test-job", testDir);
    assert.ok(cp2.isStepComplete("firefly_assets"), "step should be complete after reload");
    assert.strictEqual(cp2.getStepArtifacts("firefly_assets").length, 1);
    cleanup();
  });

  it("requeued job skips completed steps", () => {
    cleanup();
    const cp = new CheckpointManager("test-job", testDir);
    cp.completeStep("firefly_assets", [{ layer: "bg", path: "/x", creditsCost: 1 }]);

    // Simulate requeue
    const cp2 = new CheckpointManager("test-job", testDir);
    if (cp2.isStepComplete("firefly_assets")) {
      // This is the "skip" path — test passes
      assert.ok(true);
    } else {
      assert.fail("requeued job should see completed step");
    }
    cleanup();
  });

  it("handles corrupt manifest gracefully", () => {
    cleanup();
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, "manifest.json"), "NOT VALID JSON");
    const cp = new CheckpointManager("test-job", testDir);
    assert.ok(!cp.isStepComplete("firefly_assets"), "should start fresh on corrupt manifest");
    cleanup();
  });
});
