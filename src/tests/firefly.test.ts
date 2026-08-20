import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SpendTracker } from "../pipeline/spendTracker";

// Each run gets its own throwaway database. Previously these tests wrote into
// the real app.db, the rows accumulated across runs, and once the day's total
// crossed the cap the suite started failing on unchanged code.
const TMP_DB = path.join(os.tmpdir(), `spendtracker_test_${process.pid}_${Date.now()}.db`);
const newTracker = () => new SpendTracker({ dbFile: TMP_DB });

after(() => {
  for (const f of [TMP_DB, `${TMP_DB}-journal`, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* already gone */ }
  }
});

describe("Firefly Client Tests", () => {
  describe("SpendTracker", () => {
    it("canSpend returns true when under cap", () => {
      const tracker = newTracker();
      // Fresh job should have zero spend
      assert.ok(tracker.canSpend("test-job-id", 1), "should allow spend on fresh job");
    });

    it("recordSpend tracks credits", () => {
      const tracker = newTracker();
      const jobId = `test-${Date.now()}`;
      tracker.recordSpend(jobId, 5);
      assert.strictEqual(tracker.getJobSpend(jobId), 5);
    });

    it("canSpend returns false when job cap exceeded", () => {
      const tracker = newTracker();
      const jobId = `cap-test-${Date.now()}`;
      // Record up to the max
      const maxPerJob = parseInt(process.env.FIREFLY_MAX_CREDITS_PER_JOB ?? "30", 10);
      tracker.recordSpend(jobId, maxPerJob);
      assert.ok(!tracker.canSpend(jobId, 1), "should deny spend when at cap");
    });

    it("an isolated database starts empty, so the suite is repeatable", () => {
      // The regression guard: this must hold on the thousandth run as much as
      // the first.
      const tracker = newTracker();
      assert.strictEqual(tracker.getJobSpend(`never-seen-${Date.now()}`), 0);
      assert.ok(tracker.canSpend(`fresh-${Date.now()}`, 1));
    });
  });
});
