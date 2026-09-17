import { z } from "zod";

export const PlatformSchema = z.enum(["tiktok_reels", "youtube_shorts", "linkedin", "general", "lesson_overview", "lesson_explainer"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const StyleTypeSchema = z.enum(["presenter", "whiteboard", "typography", "stock_footage", "photo_story"]);
export type StyleType = z.infer<typeof StyleTypeSchema>;

export interface ResearcherInput {
  sourceText: string;
  platform?: Platform;
  styleHint?: StyleType;
  audienceHint?: string;
  seriesContext?: string;
}

// Deliberately NOT a Zod-validated structured schema, and deliberately NOT a field on
// ResearchPack. This is live web-search context — a different trust tier from the source-text-
// grounded claims[] array, which excerptGrounded() verifies verbatim against the user's own
// upload. Mixing the two would let ungrounded web content ride along as if it had passed the
// same anti-hallucination check. Free text (not bullets/schema) because Gemini's search-grounding
// tool and strict JSON response mode don't combine well in one call — forcing structure here would
// mean a second cleanup call just to reshape it, for a field that's only ever injected into a
// prompt, never rendered as structured UI.
export interface WebContext {
  asOf: string;        // ISO timestamp — staleness is visible, not hidden
  summary: string;     // 3-5 sentences, free text
  citations: string[]; // source URLs from Gemini's grounding metadata, if any
}

export const ResearchPlanSchema = z.object({
  sourceType: z.enum(["essay", "notes", "paper", "list", "transcript", "mixed", "too_thin"]),
  language: z.string().default("en"),
  estimatedDensity: z.enum(["sparse", "moderate", "dense"]),
  domain: z.string(),
  extractionStrategy: z.enum(["full_synthesis", "angle_first", "claim_harvest", "outline_expand"]),
  focusSections: z.array(z.string()).default([]),
  riskFlags: z.array(z.string()).default([]),
  maxClaims: z.number().min(3).max(16).default(10),
  maxBeats: z.number().min(4).max(10).default(6),
  skipReason: z.string().optional(),
  // Data-frame sensemaking (Klein): the Planner commits to a testable prediction about what the
  // document will actually yield, BEFORE extraction runs. The Extractor's real output is then
  // compared against it. A large mismatch means the Planner misread the document — which is a
  // different failure from "the Extractor did its job badly", and calls for re-planning with a
  // different strategy rather than patching the same output again.
  expectedClaimCount: z.number().min(0).max(30).default(8),
  expectedEvidenceType: z.enum(["statistical", "anecdotal", "conceptual", "mixed"]).default("mixed"),
});
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

export const PrimaryAngleSchema = z.object({
  id: z.string(),
  label: z.string(),
  rationale: z.string(),
  retentionHook: z.string(),
  emotionalTone: z.enum(["curious", "urgent", "inspiring", "analytical", "cautionary", "playful"]),
});

export const AlternateAngleSchema = z.object({
  id: z.string(),
  label: z.string(),
  rationale: z.string(),
});

export const SpineBeatSchema = z.object({
  beatId: z.string(),
  role: z.enum(["hook", "context", "tension", "insight", "proof", "turn", "cta"]),
  point: z.string(),
  mustInclude: z.boolean().default(false),
  estimatedSeconds: z.number().default(5),
});

export const NarrativeSpineSchema = z.object({
  frameworkHint: z.enum(["pas", "hook_body_cta", "heros_journey_short", "listicle", "myth_bust"]),
  beats: z.array(SpineBeatSchema),
});

export const ClaimSchema = z.object({
  claimId: z.string(),
  text: z.string(),
  support: z.enum(["direct", "inferred", "unknown"]),
  sourceExcerpt: z.string().optional(),
  visualPotential: z.enum(["high", "medium", "low"]).default("medium"),
  risk: z.enum(["none", "ymyl", "contested", "outdated_risk"]).default("none"),
});

export const PlatformFitSchema = z.object({
  platform: PlatformSchema.default("general"),
  targetSeconds: z.object({ min: z.number(), max: z.number() }),
  hookMustLandBySeconds: z.number().default(3),
  ctaStyle: z.string(),
});

export const ResearchPackSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  topic: z.string(),
  oneLiner: z.string(),
  audience: z.string(),
  promise: z.string(),
  primaryAngle: PrimaryAngleSchema,
  alternateAngles: z.array(AlternateAngleSchema).default([]),
  narrativeSpine: NarrativeSpineSchema,
  claims: z.array(ClaimSchema),
  visualMotifs: z.array(z.string()).default([]),
  termsToDefine: z.array(z.string()).default([]),
  numbersWorthShowing: z.array(z.string()).default([]),
  platformFit: PlatformFitSchema,
  openQuestions: z.array(z.string()).default([]),
  doNotClaim: z.array(z.string()).default([]),
  contentWarnings: z.array(z.string()).default([]),
  scriptBrief: z.string(),
});
export type ResearchPack = z.infer<typeof ResearchPackSchema>;

export const CritiqueIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(["hard", "soft"]),
  path: z.string(),
  problem: z.string(),
  fixInstruction: z.string(),
});

export const ResearchCritiqueSchema = z.object({
  overall: z.enum(["accept", "repair"]),
  issues: z.array(CritiqueIssueSchema).default([]),
  improvedHook: z.string().optional(),
  claimsToDrop: z.array(z.string()).optional(),
});
export type ResearchCritique = z.infer<typeof ResearchCritiqueSchema>;
