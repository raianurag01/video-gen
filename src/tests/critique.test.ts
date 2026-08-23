import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_REPAIR_CONFIDENCE,
  CONFIDENCE_FLOOR,
  SEVERITY,
  assess,
  planRepairs,
  summarise,
  type Finding,
  type FindingKind,
} from "../pipeline/critique";

const f = (kind: FindingKind, confidence: number, segmentId = "s1"): Finding => ({
  kind, confidence, segmentId, atSeconds: 1, observation: `${kind} seen`,
});

test("filtering what the critic says", async (t) => {
  // A vision model asked to find problems will find problems. Without a floor
  // it reports something on every shot, the user learns to ignore it, and an
  // ignored critic is worse than none because it still costs money per run.
  await t.test("low-confidence findings are discarded, and counted", () => {
    const r = assess([f("wrong_subject", 0.2), f("subject_cropped", 0.9)]);
    assert.equal(r.findings.length, 1);
    assert.equal(r.discardedLowConfidence, 1);
  });

  await t.test("the floor is inclusive at its own value", () => {
    assert.equal(assess([f("wrong_subject", CONFIDENCE_FLOOR)]).findings.length, 1);
    assert.equal(assess([f("wrong_subject", CONFIDENCE_FLOOR - 0.01)]).findings.length, 0);
  });

  await t.test("nothing found is a clean verdict, not an empty one", () => {
    const r = assess([]);
    assert.equal(r.verdict, "clean");
    assert.match(summarise(r), /Looks right/);
  });

  // Discarding quietly would let a run that saw six shaky problems report the
  // same as a run that saw none.
  await t.test("a clean verdict still admits what it threw away", () => {
    assert.match(summarise(assess([f("wrong_subject", 0.1)])), /1 low-confidence/);
  });
});

test("severity", async (t) => {
  // No amount of polish rescues a picture of the wrong thing — the video is
  // about something else.
  await t.test("a wrong picture blocks; an off grade does not", () => {
    assert.equal(assess([f("wrong_subject", 0.9)]).verdict, "blocked");
    assert.equal(assess([f("tonal_mismatch", 0.9)]).verdict, "needs_attention");
  });

  await t.test("a baked-in watermark blocks too", () => {
    assert.equal(assess([f("unwanted_text", 0.9)]).verdict, "blocked");
  });

  await t.test("worst first, then most confident — the order a person reads in", () => {
    const r = assess([
      f("tonal_mismatch", 0.99),
      f("subject_cropped", 0.7),
      f("wrong_subject", 0.65),
      f("subject_cropped", 0.95),
    ]);
    assert.deepEqual(r.findings.map((x) => x.kind), [
      "wrong_subject", "subject_cropped", "subject_cropped", "tonal_mismatch",
    ]);
    assert.equal(r.findings[1].confidence, 0.95);
  });

  await t.test("every kind has a severity", () => {
    for (const k of Object.keys(SEVERITY) as FindingKind[]) {
      assert.ok(["blocking", "notable", "cosmetic"].includes(SEVERITY[k]), k);
    }
  });
});

// The narrowness is the design. A repair costs money and can itself be wrong.
test("which repairs run unattended", async (t) => {
  await t.test("a confidently wrong picture is re-sourced", () => {
    const r = planRepairs([f("wrong_subject", 0.9)]);
    assert.equal(r.length, 1);
    assert.equal(r[0].action, "resource");
    assert.equal(r[0].segmentId, "s1");
  });

  await t.test("a merely believable one is not — the bar to act is higher", () => {
    assert.equal(planRepairs([f("wrong_subject", AUTO_REPAIR_CONFIDENCE - 0.05)]).length, 0);
    assert.ok(AUTO_REPAIR_CONFIDENCE > CONFIDENCE_FLOOR, "acting must be harder than reporting");
  });

  // Blocking but deliberately manual: the same search returns watermarked stock
  // from the same contributor, so retrying burns money to arrive back here.
  await t.test("a watermark is reported, never auto-repaired", () => {
    assert.equal(assess([f("unwanted_text", 0.99)]).verdict, "blocked");
    assert.equal(planRepairs([f("unwanted_text", 0.99)]).length, 0);
  });

  // These describe the source, not a mistake in the edit. The planner already
  // refuses to move an image it cannot move; a critique overriding that would
  // undo a correct decision.
  await t.test("source properties are never auto-repaired", () => {
    for (const k of ["subject_cropped", "low_resolution", "tonal_mismatch"] as FindingKind[]) {
      assert.equal(planRepairs([f(k, 0.99)]).length, 0, k);
    }
  });

  await t.test("a finding with no segment cannot be acted on", () => {
    const orphan: Finding = { kind: "wrong_subject", confidence: 0.99, atSeconds: 2, observation: "x" };
    assert.equal(planRepairs([orphan]).length, 0);
  });

  await t.test("the repair carries the reason, so a log explains itself", () => {
    assert.match(planRepairs([f("wrong_subject", 0.95)])[0].reason, /wrong_subject seen/);
  });
});

import { subjectOnly } from "../agents/videoCritic";

test("stripping staging from a scene's intent", async (t) => {
  // Run against a dual-host script the critic blocked all eight frames, every
  // one for "wrong_subject", with observations like "Kamal is not visible" —
  // the scripted intent describes HOSTS ON CAMERA and a photo story has none.
  await t.test("host names and performance direction go", () => {
    assert.equal(
      subjectOnly("Kamal explains, gesturing at a rising food and beverage graph", ["Kamal", "Anurag"]),
      "at a rising food and beverage graph"
    );
  });

  await t.test("the actual subject survives untouched", () => {
    const intent = "A packed esports arena at night";
    assert.equal(subjectOnly(intent, ["Kamal", "Anurag"]), intent);
  });

  // Host names arrive from the environment. A regex metacharacter in one would
  // either throw or match the wrong thing, which is why no regex is built.
  await t.test("a host name with punctuation cannot break it", () => {
    assert.doesNotThrow(() => subjectOnly("A quiet room", ["A.(*", "["]));
  });

  await t.test("an empty intent stays empty rather than becoming noise", () => {
    assert.equal(subjectOnly("", ["Kamal"]), "");
  });
});
