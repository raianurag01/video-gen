import test from "node:test";
import assert from "node:assert/strict";
import { THRESHOLDS, distillBuildLessons, type BuildObservation } from "../pipeline/lessons";

const obs = (kind: BuildObservation["kind"], n: number, prefix = "x"): BuildObservation[] =>
  Array.from({ length: n }, (_, i) => ({ kind, subject: `${prefix}${i}` }));

test("what counts as a lesson", async (t) => {
  // The failure mode of a learning loop is not learning nothing — it is filling
  // the table with true, useless sentences that crowd out the few that matter.
  // Every agent injects the top-ranked lessons into every prompt.
  await t.test("a build where everything worked teaches nothing", () => {
    assert.deepEqual(distillBuildLessons([]), []);
  });

  // Stock coverage is uneven. One miss says more about the library than about
  // the model; three in one build says the keyword extractor is reaching for
  // things photographs cannot depict.
  await t.test("one stock rejection is noise, three is a habit", () => {
    assert.equal(distillBuildLessons(obs("stock_rejected", 1)).length, 0);
    assert.equal(distillBuildLessons(obs("stock_rejected", 2)).length, 0);
    assert.equal(distillBuildLessons(obs("stock_rejected", 3)).length, 1);
  });

  // A host name or "overlay" in an asset label is unambiguously a mistake, not
  // bad luck, so it does not need to repeat before it is worth correcting.
  await t.test("a single unsearchable asset label is already a lesson", () => {
    const ls = distillBuildLessons(obs("unsearchable_asset_label", 1));
    assert.equal(ls.length, 1);
    assert.equal(ls[0].agent, "scriptWriter");
  });

  await t.test("every threshold is honoured exactly", () => {
    for (const [kind, n] of Object.entries(THRESHOLDS) as Array<[BuildObservation["kind"], number]>) {
      assert.equal(distillBuildLessons(obs(kind, n - 1)).length, 0, `${kind} below threshold`);
      assert.equal(distillBuildLessons(obs(kind, n)).length, 1, `${kind} at threshold`);
    }
  });

  // Twenty bad keywords is still one thing to learn. Emitting one rule per
  // incident is exactly how the table drowns.
  await t.test("a flood of one kind still yields a single rule", () => {
    assert.equal(distillBuildLessons(obs("stock_rejected", 40)).length, 1);
  });

  await t.test("different kinds are distinct lessons for the right agents", () => {
    const ls = distillBuildLessons([
      ...obs("stock_rejected", 3),
      ...obs("unsearchable_asset_label", 1),
      ...obs("undersized_generation", 2),
    ]);
    assert.equal(ls.length, 3);
    assert.deepEqual(new Set(ls.map((l) => l.agent)), new Set(["styleDirector", "scriptWriter", "imageGen"]));
  });
});

test("the rules themselves", async (t) => {
  // A rule goes into a system prompt. It has to tell the model what to DO, not
  // report what happened — the incident belongs in feedbackText.
  await t.test("rules are instructions, not incident reports", () => {
    const all = distillBuildLessons([
      ...obs("stock_rejected", 3),
      ...obs("unsearchable_asset_label", 1),
      ...obs("undersized_generation", 2),
      ...obs("generation_failed", 2),
    ]);
    for (const l of all) {
      assert.ok(l.rule.length > 40, `too terse to act on: ${l.rule}`);
      assert.doesNotMatch(l.rule, /scene \d|this build|\d+ keyword/i, `rule reports an incident: ${l.rule}`);
    }
  });

  await t.test("the evidence lives in feedbackText, with examples", () => {
    const l = distillBuildLessons(obs("stock_rejected", 3, "publisher billing "))[0];
    assert.match(l.feedbackText, /3 keyword/);
    assert.match(l.feedbackText, /publisher billing/);
  });

  await t.test("examples are capped so a rule stays readable", () => {
    const l = distillBuildLessons(obs("stock_rejected", 40))[0];
    assert.ok((l.feedbackText.match(/"/g) ?? []).length <= 6, l.feedbackText);
  });

  await t.test("duplicate subjects are not listed twice", () => {
    const l = distillBuildLessons(
      Array.from({ length: 4 }, () => ({ kind: "stock_rejected" as const, subject: "same" }))
    )[0];
    assert.equal((l.feedbackText.match(/"same"/g) ?? []).length, 1);
  });

  // Confidence feeds the ranking that decides which lessons reach a prompt at
  // all, so a weak signal must not outrank a strong one.
  await t.test("confidence reflects how sure the signal is", () => {
    const strong = distillBuildLessons(obs("unsearchable_asset_label", 1))[0];
    const weak = distillBuildLessons(obs("generation_failed", 2))[0];
    assert.ok(strong.confidence > weak.confidence, `${strong.confidence} vs ${weak.confidence}`);
  });

  await t.test("every rule names an agent that exists in the memory scope", () => {
    const valid = new Set(["scriptWriter", "styleDirector", "imageGen", "musicComposer", "videoRenderer", "assetMatcher", "publisher", "momentExtractor"]);
    for (const l of distillBuildLessons([...obs("stock_rejected", 3), ...obs("unsearchable_asset_label", 1), ...obs("undersized_generation", 2), ...obs("generation_failed", 2)])) {
      assert.ok(valid.has(l.agent), l.agent);
    }
  });
});
