import test from "node:test";
import assert from "node:assert/strict";
import { excerptGrounded, validateResearchPack, detectFrameMismatch } from "../agents/researcher/validators";
import { buildStridedSample } from "../agents/researcher/prompts";
import { ResearchPack, ResearchPlan } from "../agents/researcher/schemas";

const SAMPLE_SOURCE_TEXT = `
Honey never spoils. Archaeologists have found pots of honey in ancient Egyptian tombs that are over 3,000 years old and still perfectly edible.
The secret lies in its unique chemical composition: low moisture content, high acidity (pH 3 to 4.5), and trace amounts of hydrogen peroxide produced by the enzyme glucose oxidase.
Because bacteria and microorganisms cannot survive in such an osmotic, acidic environment, honey remains preserved indefinitely if kept sealed.
`;

const VALID_PLAN: ResearchPlan = {
  sourceType: "essay",
  language: "en",
  estimatedDensity: "moderate",
  domain: "food science",
  extractionStrategy: "full_synthesis",
  focusSections: [],
  riskFlags: [],
  maxClaims: 10,
  maxBeats: 6,
  expectedClaimCount: 8,
  expectedEvidenceType: "mixed",
};

const VALID_PACK: ResearchPack = {
  schemaVersion: 1,
  topic: "Why Honey Never Spoils in Tombs",
  oneLiner: "Honey lasts thousands of years due to low moisture and high acidity.",
  audience: "Curious minds and food science enthusiasts",
  promise: "Discover the 3 chemistry secrets behind immortal food.",
  primaryAngle: {
    id: "curiosity_gap",
    label: "3000 Year Old Edible Honey",
    rationale: "Creates an intriguing historical hook",
    retentionHook: "Why did 3000 year old honey in Egyptian tombs never spoil?",
    emotionalTone: "curious",
  },
  alternateAngles: [],
  narrativeSpine: {
    frameworkHint: "hook_body_cta",
    beats: [
      { beatId: "b1", role: "hook", point: "Egyptian tomb honey is still edible after 3000 years.", mustInclude: true, estimatedSeconds: 6 },
      { beatId: "b2", role: "context", point: "Water content is extremely low in honey.", mustInclude: true, estimatedSeconds: 8 },
      { beatId: "b3", role: "insight", point: "High acidity and hydrogen peroxide stop bacterial growth.", mustInclude: true, estimatedSeconds: 12 },
      { beatId: "b4", role: "cta", point: "Follow for more mind-blowing food chemistry shorts!", mustInclude: true, estimatedSeconds: 4 },
    ],
  },
  claims: [
    {
      claimId: "c1",
      text: "Pot of honey in ancient Egyptian tombs are over 3000 years old and edible.",
      support: "direct",
      sourceExcerpt: "pots of honey in ancient Egyptian tombs that are over 3,000 years old and still perfectly edible",
      visualPotential: "high",
      risk: "none",
    },
    {
      claimId: "c2",
      text: "Glucose oxidase enzyme produces trace hydrogen peroxide in honey.",
      support: "direct",
      sourceExcerpt: "hydrogen peroxide produced by the enzyme glucose oxidase",
      visualPotential: "medium",
      risk: "none",
    },
    {
      claimId: "c3",
      text: "Honey's low moisture creates a hostile osmotic environment for bacteria.",
      support: "inferred",
      visualPotential: "high",
      risk: "none",
    },
  ],
  visualMotifs: ["ancient clay honey jar", "Egyptian tomb entrance", "chemical beaker"],
  termsToDefine: ["glucose oxidase", "osmotic pressure"],
  numbersWorthShowing: ["3,000 years", "pH 3 to 4.5"],
  platformFit: {
    platform: "general",
    targetSeconds: { min: 30, max: 60 },
    hookMustLandBySeconds: 3,
    ctaStyle: "follow for more",
  },
  openQuestions: [],
  doNotClaim: ["Honey cures all illnesses"],
  contentWarnings: [],
  scriptBrief: `
This video explores why honey found in ancient Egyptian tombs remains edible after 3000 years.
Start with a strong curiosity hook about eating 3000-year-old tomb honey.
Then break down the two main scientific mechanisms: low moisture content and acidic pH (3 to 4.5).
Highlight how glucose oxidase creates hydrogen peroxide to kill bacteria.
End with a fast call-to-action asking viewers to follow for more food science mysteries.
Ensure visual motifs like clay jars and chemical pH scales are used in visual scenes.
`.repeat(5),
};

test("Strided Sample — short text is returned untouched", () => {
  const short = "Honey never spoils.";
  assert.equal(buildStridedSample(short, 3000, 5), short);
});

test("Strided Sample — long text samples the WHOLE document, not just the opening", () => {
  // Distinct markers at the start, middle and end. The old slice(0, 3000) would only ever
  // surface START — the entire point of this fix is that MIDDLE and END reach the Planner too.
  const filler = "x".repeat(4000);
  const doc = `START_MARKER ${filler} MIDDLE_MARKER ${filler} END_MARKER`;
  const sample = buildStridedSample(doc, 3000, 5);

  assert.ok(sample.includes("START_MARKER"), "opening must be present");
  assert.ok(sample.includes("END_MARKER"), "end of document must be reachable");
  assert.ok(sample.length < doc.length, "sample must actually be smaller than the source");
  assert.ok(sample.includes("SAMPLED DOCUMENT"), "model must be told this is a sample with gaps");
  assert.ok(!buildStridedSample(doc, 3000, 5).includes("undefined"));
});

test("Frame Mismatch — silent when the plan's expectation held", () => {
  // VALID_PACK has 3 claims; expecting 4 is within the tolerance band (ratio 0.75).
  const plan: ResearchPlan = { ...VALID_PLAN, expectedClaimCount: 4, expectedEvidenceType: "mixed" };
  assert.equal(detectFrameMismatch(VALID_PACK, plan), null);
});

test("Frame Mismatch — flags a badly wrong claim-volume prediction", () => {
  // Planner predicted a fact-dense doc (20 claims); extraction found 3. The plan misread it.
  const plan: ResearchPlan = { ...VALID_PLAN, expectedClaimCount: 20 };
  const mismatch = detectFrameMismatch(VALID_PACK, plan);
  assert.ok(mismatch, "a 3-vs-20 miss must be flagged");
  assert.equal(mismatch.reason, "claim_volume");
});

test("Frame Mismatch — flags 'statistical' prediction on a doc with no figures", () => {
  const noNumbers: ResearchPack = {
    ...VALID_PACK,
    claims: VALID_PACK.claims.map((c, i) => ({ ...c, claimId: `n${i}`, text: "Honey resists spoilage." })),
  };
  const plan: ResearchPlan = { ...VALID_PLAN, expectedClaimCount: 3, expectedEvidenceType: "statistical" };
  const mismatch = detectFrameMismatch(noNumbers, plan);
  assert.ok(mismatch, "predicting statistical evidence and finding none must be flagged");
  assert.equal(mismatch.reason, "evidence_type");
});

test("Researcher Validator — Excerpt Grounding (Anti-Hallucination Gate)", () => {
  const validExcerpt = "pots of honey in ancient Egyptian tombs that are over 3,000 years old and still perfectly edible";
  assert.equal(excerptGrounded(validExcerpt, SAMPLE_SOURCE_TEXT), true);

  const fakeExcerpt = "Honey was declared the official currency of King Tut in 1323 BC";
  assert.equal(excerptGrounded(fakeExcerpt, SAMPLE_SOURCE_TEXT), false);
});

test("Researcher Validator — Valid ResearchPack Passes Verification", () => {
  const result = validateResearchPack(VALID_PACK, SAMPLE_SOURCE_TEXT, VALID_PLAN);
  assert.equal(result.status, "ok");
  assert.equal(result.hardFailures.length, 0);
  assert.ok(result.score >= 0.85);
});

test("Researcher Validator — Detects Ungrounded Excerpt Hard Failure", () => {
  const invalidPack: ResearchPack = {
    ...VALID_PACK,
    claims: [
      {
        claimId: "fake_claim",
        text: "King Tut bought honey for 100 gold coins",
        support: "direct",
        sourceExcerpt: "King Tut bought honey for 100 gold coins in 1300 BC",
        visualPotential: "high",
        risk: "none",
      },
    ],
  };

  const result = validateResearchPack(invalidPack, SAMPLE_SOURCE_TEXT, VALID_PLAN);
  assert.equal(result.status, "failed");
  assert.ok(result.hardFailures.some((f) => f.includes("H_EXCERPT_GROUNDED")));
});

test("Researcher Validator — Detects Invalid Spine Ends Hard Failure", () => {
  const invalidPack: ResearchPack = {
    ...VALID_PACK,
    narrativeSpine: {
      frameworkHint: "pas",
      beats: [
        { beatId: "b1", role: "context", point: "Context first instead of hook", mustInclude: true, estimatedSeconds: 5 },
        { beatId: "b2", role: "cta", point: "Call to action in middle", mustInclude: true, estimatedSeconds: 5 },
      ],
    },
  };

  const result = validateResearchPack(invalidPack, SAMPLE_SOURCE_TEXT, VALID_PLAN);
  assert.equal(result.status, "failed");
  assert.ok(result.hardFailures.some((f) => f.includes("H_SPINE_ENDS")));
});

test("Researcher Validator — Detects Hook Length Boundary Hard Failure", () => {
  const invalidPack: ResearchPack = {
    ...VALID_PACK,
    primaryAngle: {
      ...VALID_PACK.primaryAngle,
      retentionHook: "Honey", // Only 1 word (< 4 words)
    },
  };

  const result = validateResearchPack(invalidPack, SAMPLE_SOURCE_TEXT, VALID_PLAN);
  assert.equal(result.status, "failed");
  assert.ok(result.hardFailures.some((f) => f.includes("H_HOOK")));
});
