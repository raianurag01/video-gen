import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

// Set BEFORE importing agentMemory, which resolves its database path at module
// load. Without this the suite writes lessons into the real store, and those
// rows are then injected into every scriptWriter prompt — a test fixture
// reaching a production prompt.
process.env.AGENT_MEMORY_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "vg-memory-")),
  "test.db"
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getRelevantLessons, recordLessonsOnce } = require("../pipeline/agentMemory") as typeof import("../pipeline/agentMemory");
import { distillBuildLessons } from "../pipeline/lessons";

const uniq = () => `zz_${Math.random().toString(36).slice(2, 10)}`;

test("recording lessons without flooding", async (t) => {
  // recordLesson() inserts unconditionally, which is right for a human writing
  // a note and wrong for an automated pass: the same build re-run distils the
  // same rule and grows a duplicate every time. Duplicates do not merely waste
  // rows — every agent injects its top lessons into every prompt, so the same
  // advice arrives three times in one system prompt.
  await t.test("the same rule is written once, however often it is offered", () => {
    const rule = `Prefer a concrete object over a process. ${uniq()}`;
    const draft = { rule, feedbackText: "first", agent: "styleDirector" as const };

    assert.equal(recordLessonsOnce([draft]).length, 1);
    assert.equal(recordLessonsOnce([draft]).length, 0, "second offer must be skipped");
    assert.equal(recordLessonsOnce([draft]).length, 0);
  });

  await t.test("dedupe ignores whitespace and case", () => {
    const rule = `Keep prompts concrete and free of brand names. ${uniq()}`;
    assert.equal(recordLessonsOnce([{ rule, feedbackText: "a", agent: "imageGen" }]).length, 1);
    assert.equal(
      recordLessonsOnce([{ rule: `  ${rule.toUpperCase()}\n `, feedbackText: "b", agent: "imageGen" }]).length,
      0
    );
  });

  await t.test("duplicates within one batch collapse", () => {
    const rule = `Write what the shot shows. ${uniq()}`;
    const written = recordLessonsOnce([
      { rule, feedbackText: "a", agent: "scriptWriter" },
      { rule, feedbackText: "b", agent: "scriptWriter" },
    ]);
    assert.equal(written.length, 1);
  });

  await t.test("genuinely different rules both land", () => {
    const a = `Rule alpha ${uniq()}`;
    const b = `Rule beta ${uniq()}`;
    const written = recordLessonsOnce([
      { rule: a, feedbackText: "", agent: "scriptWriter" },
      { rule: b, feedbackText: "", agent: "styleDirector" },
    ]);
    assert.equal(written.length, 2);
  });

  await t.test("an empty batch touches nothing", () => {
    assert.deepEqual(recordLessonsOnce([]), []);
  });
});

// The whole point of the exercise: four agents have been reading from a table
// nothing ever wrote to.
test("a recorded lesson reaches the agent that needs it", async (t) => {
  await t.test("it surfaces to its own agent", () => {
    const rule = `Scriptwriter guidance ${uniq()}`;
    recordLessonsOnce([{ rule, feedbackText: "", agent: "scriptWriter" }]);
    assert.ok(getRelevantLessons({ agent: "scriptWriter" }, 50).includes(rule));
  });

  await t.test("and not to an unrelated one", () => {
    const rule = `Image guidance ${uniq()}`;
    recordLessonsOnce([{ rule, feedbackText: "", agent: "imageGen" }]);
    assert.ok(!getRelevantLessons({ agent: "publisher" }, 50).includes(rule));
  });

  await t.test("a distilled build lesson makes the whole trip", () => {
    // End to end: observations in, a rule out, stored, surfaced to the agent.
    const subject = uniq();
    const drafts = distillBuildLessons([
      { kind: "unsearchable_asset_label", subject },
    ]);
    assert.equal(drafts.length, 1);
    recordLessonsOnce(drafts);
    assert.ok(
      getRelevantLessons({ agent: "scriptWriter" }, 50).some((l) => l.includes("visual.asset")),
      "the scriptwriter should now be told about asset labels"
    );
  });
});
