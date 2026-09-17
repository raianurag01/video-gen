import test from "node:test";
import assert from "node:assert/strict";
import { resolvePlatform, getPlatformSpec } from "../pipeline/platformSpec";
import { validateResearchPack } from "../agents/researcher/validators";
import { validateScript } from "../agents/scriptCritic/validators";
import type { ResearchPack } from "../agents/researcher/schemas";

// ── Minimal fixtures ──

// A valid ResearchPack whose last beat is NOT "cta" (it's "insight" — a
// summary/wrap-up, which is what a lesson explainer would naturally end with).
function makePack(lastBeatRole: string): ResearchPack {
  return {
    topic: "How Transformers Work in Neural Networks",
    primaryAngle: {
      id: "a1",
      label: "Attention is all you need",
      rationale: "Core mechanism explained clearly",
      retentionHook: "Most people misunderstand transformers entirely",
      emotionalTone: "curious",
    },
    alternateAngles: [],
    narrativeSpine: {
      frameworkHint: "hook_body_cta",
      beats: [
        { beatId: "b1", role: "hook", point: "Open with the question", mustInclude: true, estimatedSeconds: 5 },
        { beatId: "b2", role: "context", point: "Background on RNNs", mustInclude: false, estimatedSeconds: 10 },
        { beatId: "b3", role: "tension", point: "Why RNNs fail at long sequences", mustInclude: true, estimatedSeconds: 10 },
        { beatId: "b4", role: "insight", point: "Self-attention mechanism", mustInclude: true, estimatedSeconds: 15 },
        { beatId: "b5", role: lastBeatRole as any, point: "Wrap up or call to action", mustInclude: false, estimatedSeconds: 5 },
      ],
    },
    claims: [
      { claimId: "c1", text: "Transformers use self-attention", support: "direct", sourceExcerpt: "Transformers use self-attention to process sequences in parallel" },
      { claimId: "c2", text: "RNNs process tokens sequentially", support: "direct", sourceExcerpt: "RNNs process tokens one at a time in sequence" },
      { claimId: "c3", text: "Attention weights are learned", support: "inferred" },
    ],
    scriptBrief: "A ".padEnd(350, "word "), // 300+ words
    visualMotifs: ["neural network diagram", "attention heatmap", "sequence animation"],
    platformFit: { platform: "general", durationRange: [30, 60] },
  } as any;
}

const SAMPLE_SOURCE = "Transformers use self-attention to process sequences in parallel. RNNs process tokens one at a time in sequence. " + "A ".padEnd(500, "word ");

const VALID_PLAN = {
  sourceType: "essay" as const,
  language: "en",
  estimatedDensity: "moderate" as const,
  domain: "machine learning",
  extractionStrategy: "full_synthesis" as const,
  focusSections: [],
  riskFlags: [],
  maxClaims: 10,
  maxBeats: 6,
  expectedClaimCount: 3,
  expectedEvidenceType: "conceptual" as const,
};

// Minimal Script fixture for validateScript tests
function makeScript(lastSceneText: string) {
  return {
    scenes: [
      { sceneId: 1, audio: { text: "Welcome to this explainer about transformers.", pauseAfter: 0.4, emphasis: ["transformers"] }, visual: { timestamp: 0, transition: "cut" }, narrator: "host_A" },
      { sceneId: 2, audio: { text: "Attention is the key mechanism.", pauseAfter: 0.4, emphasis: ["key"] }, visual: { timestamp: 5, transition: "cut" }, narrator: "host_A" },
      { sceneId: 3, audio: { text: "Self-attention lets the model focus.", pauseAfter: 0.4, emphasis: ["focus"] }, visual: { timestamp: 10, transition: "cut" }, narrator: "host_A" },
      { sceneId: 4, audio: { text: "This enables parallel processing.", pauseAfter: 0.4, emphasis: ["parallel"] }, visual: { timestamp: 15, transition: "cut" }, narrator: "host_A" },
      { sceneId: 5, audio: { text: lastSceneText, pauseAfter: 0.4, emphasis: [] }, visual: { timestamp: 20, transition: "cut" }, narrator: "host_A" },
    ],
    meta: { totalSeconds: 35, framework: "hook_body_cta" },
  } as any;
}

// ── Tests ──

test("explainer mode", async (t) => {
  // 3a: CTA rule follows platform in researcher validator

  await t.test("lesson explainer with non-cta last beat passes researcher validation", () => {
    const pack = makePack("insight"); // last beat is "insight", not "cta"
    const result = validateResearchPack(pack, SAMPLE_SOURCE, VALID_PLAN, "lesson_explainer");
    const ctaFailures = result.hardFailures.filter((f) => f.includes("H_SPINE_ENDS") && f.includes("cta"));
    assert.equal(ctaFailures.length, 0, `should not fail on CTA for lesson_explainer, got: ${ctaFailures.join(", ")}`);
  });

  await t.test("general platform with non-cta last beat fails researcher validation", () => {
    const pack = makePack("insight");
    const result = validateResearchPack(pack, SAMPLE_SOURCE, VALID_PLAN, "general");
    const ctaFailures = result.hardFailures.filter((f) => f.includes("H_SPINE_ENDS") && f.includes("cta"));
    assert.ok(ctaFailures.length > 0, "should fail on CTA for general platform");
  });

  await t.test("lesson_overview with non-cta last beat passes researcher validation", () => {
    const pack = makePack("insight");
    const result = validateResearchPack(pack, SAMPLE_SOURCE, VALID_PLAN, "lesson_overview");
    const ctaFailures = result.hardFailures.filter((f) => f.includes("H_SPINE_ENDS") && f.includes("cta"));
    assert.equal(ctaFailures.length, 0, "should not fail on CTA for lesson_overview");
  });

  // backward compat: no platform arg → same as before (requires cta)
  await t.test("missing platform still requires cta last beat", () => {
    const pack = makePack("insight");
    const result = validateResearchPack(pack, SAMPLE_SOURCE, VALID_PLAN);
    const ctaFailures = result.hardFailures.filter((f) => f.includes("H_SPINE_ENDS") && f.includes("cta"));
    assert.ok(ctaFailures.length > 0, "should fail on CTA when no platform specified");
  });

  // 3b: Long-form explainer platform variant

  await t.test("lesson_explainer resolves to a valid platform", () => {
    assert.equal(resolvePlatform("lesson_explainer"), "lesson_explainer");
  });

  await t.test("lesson_explainer target duration is 5-10 minutes", () => {
    const spec = getPlatformSpec("lesson_explainer");
    assert.deepEqual(spec.targetDurationRange, [300, 600]);
  });

  // 3a: CTA rule follows platform in script critic validator

  await t.test("script critic skips CTA warning for lesson_explainer platform", () => {
    const script = makeScript("That wraps up our deep dive into transformers.");
    const result = validateScript(script, "typography", "lesson_explainer");
    const ctaWarnings = result.softWarnings.filter((w) => w.includes("CTA"));
    assert.equal(ctaWarnings.length, 0, `should not warn about CTA for lesson_explainer, got: ${ctaWarnings.join(", ")}`);
  });

  await t.test("script critic warns about missing CTA for general platform", () => {
    const script = makeScript("That wraps up our deep dive into transformers.");
    const result = validateScript(script, "typography", "general");
    const ctaWarnings = result.softWarnings.filter((w) => w.includes("CTA"));
    assert.ok(ctaWarnings.length > 0, "should warn about missing CTA for general platform");
  });

  await t.test("script critic skips CTA warning for lesson_overview platform", () => {
    const script = makeScript("That wraps up this lesson overview.");
    const result = validateScript(script, "typography", "lesson_overview");
    const ctaWarnings = result.softWarnings.filter((w) => w.includes("CTA"));
    assert.equal(ctaWarnings.length, 0, "should not warn about CTA for lesson_overview");
  });
});
