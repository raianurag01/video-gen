import { ResearchPack, ResearchPlan } from "./schemas";
import { getPlatformSpec } from "../../pipeline/platformSpec";

export interface VerificationResult {
  status: "ok" | "degraded" | "failed";
  score: number;
  hardFailures: string[];
  softWarnings: string[];
}

/**
 * Normalizes text for anti-hallucination substring matching.
 * Removes extra whitespace and non-alphanumeric characters, lowercases.
 */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .trim();
}

/**
 * Verifies if a claim's excerpt exists verbatim in the source text.
 */
export function excerptGrounded(excerpt: string, sourceText: string): boolean {
  const normExcerpt = normalizeText(excerpt);
  const normSource = normalizeText(sourceText);

  if (normExcerpt.length < 10) return false;
  return normSource.includes(normExcerpt);
}

/**
 * Data-frame mismatch check (Klein's sensemaking loop): did the document actually contain what
 * the Planner predicted it would?
 *
 * This is deliberately NOT a pass/fail quality check — a pack can be perfectly valid and still
 * mismatch the plan. It answers a different question: "was the PLAN wrong?" A plan built on a
 * misread of the source can't be fixed by re-running the same extraction, which is exactly the
 * loop the repair stage would otherwise get stuck in.
 *
 * Returns null when the plan's expectation held.
 */
export function detectFrameMismatch(
  pack: ResearchPack,
  plan: ResearchPlan
): { reason: string; expected: string; actual: string } | null {
  const claims = pack.claims ?? [];
  const expected = plan.expectedClaimCount ?? 8;

  // Only flag a *large* miss. Small deviations are normal and re-planning is not free.
  if (expected > 0) {
    const ratio = claims.length / expected;
    if (ratio <= 0.4 || ratio >= 2.5) {
      return {
        reason: "claim_volume",
        expected: `~${expected} claims`,
        actual: `${claims.length} claims`,
      };
    }
  }

  // Evidence type: did we predict a numbers-driven doc and get no numbers (or vice versa)?
  if (claims.length >= 3) {
    const numericClaims = claims.filter((c) => /\d/.test(c.text)).length;
    const numericShare = numericClaims / claims.length;
    if (plan.expectedEvidenceType === "statistical" && numericShare < 0.25) {
      return {
        reason: "evidence_type",
        expected: "statistical (numbers carry the argument)",
        actual: `only ${Math.round(numericShare * 100)}% of claims contain figures`,
      };
    }
    if (plan.expectedEvidenceType === "conceptual" && numericShare > 0.75) {
      return {
        reason: "evidence_type",
        expected: "conceptual (ideas/definitions)",
        actual: `${Math.round(numericShare * 100)}% of claims are figure-heavy`,
      };
    }
  }

  return null;
}

/**
 * Pure deterministic validation pass on a ResearchPack.
 */
export function validateResearchPack(
  pack: ResearchPack,
  sourceText: string,
  plan: ResearchPlan,
  platform?: string
): VerificationResult {
  const hardFailures: string[] = [];
  const softWarnings: string[] = [];

  // 1. Topic check
  if (!pack.topic || pack.topic.length < 6 || pack.topic.length > 80) {
    hardFailures.push(`H_TOPIC: topic length must be between 6 and 80 characters (got ${pack.topic?.length ?? 0})`);
  }

  // 2. Hook word count check
  const hookWords = pack.primaryAngle?.retentionHook ? pack.primaryAngle.retentionHook.trim().split(/\s+/).length : 0;
  if (hookWords < 4 || hookWords > 20) {
    hardFailures.push(`H_HOOK: retentionHook word count must be between 4 and 20 words (got ${hookWords})`);
  }

  // 3. Spine structural boundary check
  const beats = pack.narrativeSpine?.beats ?? [];
  if (beats.length < 4 || beats.length > 10) {
    hardFailures.push(`H_SPINE_LEN: beats count must be between 4 and 10 (got ${beats.length})`);
  }
  if (beats.length > 0) {
    if (beats[0].role !== "hook") {
      hardFailures.push(`H_SPINE_ENDS: first beat role must be 'hook' (got '${beats[0].role}')`);
    }
    if (getPlatformSpec(platform).requiresCta && beats[beats.length - 1].role !== "cta") {
      hardFailures.push(`H_SPINE_ENDS: last beat role must be 'cta' (got '${beats[beats.length - 1].role}')`);
    }
  }

  // 4. Claims count check
  const claims = pack.claims ?? [];
  if (claims.length < 3 || claims.length > 16) {
    hardFailures.push(`H_CLAIM_COUNT: claims count must be between 3 and 16 (got ${claims.length})`);
  }

  // 5. Anti-hallucination excerpt grounding check
  let directClaimCount = 0;
  for (const claim of claims) {
    if (claim.support === "direct") {
      directClaimCount++;
      if (!claim.sourceExcerpt || claim.sourceExcerpt.length < 10) {
        hardFailures.push(`H_EXCERPT_GROUNDED: claim '${claim.claimId}' support is 'direct' but excerpt is missing or too short`);
      } else if (!excerptGrounded(claim.sourceExcerpt, sourceText)) {
        hardFailures.push(`H_EXCERPT_GROUNDED: claim '${claim.claimId}' excerpt ("${claim.sourceExcerpt.slice(0, 40)}...") was NOT found verbatim in source material`);
      }
    }
  }

  // 6. Script brief word count check
  const briefWords = pack.scriptBrief ? pack.scriptBrief.trim().split(/\s+/).length : 0;
  if (briefWords < 300 || briefWords > 1200) {
    hardFailures.push(`H_BRIEF_LEN: scriptBrief word count must be between 300 and 1200 words (got ${briefWords})`);
  }

  // 7. Visual motifs count check
  const motifs = pack.visualMotifs ?? [];
  if (motifs.length < 3 || motifs.length > 10) {
    hardFailures.push(`H_MOTIFS: visualMotifs count must be between 3 and 10 (got ${motifs.length})`);
  }

  // --- Soft Warnings ---
  const hasInsight = beats.some((b) => b.role === "insight" || b.role === "proof");
  if (!hasInsight) {
    softWarnings.push("S_NO_PROOF: narrative spine has no beat with role 'insight' or 'proof'");
  }

  if (directClaimCount === 0 && claims.length >= 3) {
    softWarnings.push("S_ALL_INFERRED: zero claims were tagged as 'direct' verbatim support");
  }

  const mustIncludeCount = beats.filter((b) => b.mustInclude).length;
  if (beats.length > 0 && mustIncludeCount / beats.length > 0.75) {
    softWarnings.push("S_TOO_MANY_MUST: >75% of beats are marked mustInclude=true");
  }

  // Score Calculation
  let score = 1.0 - hardFailures.length * 0.2 - softWarnings.length * 0.05;
  if (directClaimCount >= 2) score += 0.05;
  score = Math.max(0, Math.min(1.0, score));

  let status: "ok" | "degraded" | "failed" = "ok";
  if (hardFailures.length > 0) {
    status = "failed";
  } else if (softWarnings.length >= 3 || score < 0.75) {
    status = "degraded";
  }

  return {
    status,
    score: Number(score.toFixed(2)),
    hardFailures,
    softWarnings,
  };
}
