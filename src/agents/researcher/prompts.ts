import { ResearcherInput, ResearchPlan, ResearchPack, ResearchCritique } from "./schemas";
import { getPlatformSpec } from "../../pipeline/platformSpec";

/**
 * Builds a representative sample of a long document within a fixed character budget.
 *
 * The Planner used to see `sourceText.slice(0, 3000)` — the first ~8.5% of what the Extractor
 * later reads (35k). For an uploaded PDF that meant judging density, domain, risk flags and
 * picking `focusSections` while blind to everything past page one: a 40-page paper whose only
 * statistics live in the results section looked "sparse" because the abstract is prose.
 *
 * Takes evenly-spaced windows across the whole document instead, for the SAME token cost.
 * The opening window is kept intact (titles/abstracts are genuinely more informative per
 * character) and the remaining budget is spread over the rest. Cut points are marked so the
 * model knows it's reading a sample with gaps, not continuous prose.
 */
export function buildStridedSample(text: string, budget = 3000, windows = 5): string {
  if (text.length <= budget) return text;

  // Opening window gets a double share; the rest split what's left.
  const otherCount = windows - 1;
  const openingLen = Math.floor((budget / windows) * 2);
  const otherLen = Math.floor((budget - openingLen) / otherCount);

  const parts: string[] = [text.slice(0, openingLen).trim()];
  const firstStart = openingLen;
  // Anchor the FINAL window to the tail of the document so conclusions/results — often where a
  // paper's real payload lives — are always reachable. Spreading starts evenly across the
  // remainder instead would leave the last ~25% permanently invisible.
  const lastStart = Math.max(firstStart, text.length - otherLen);
  const stride = otherCount > 1 ? (lastStart - firstStart) / (otherCount - 1) : 0;

  for (let i = 0; i < otherCount; i++) {
    const start = Math.floor(firstStart + stride * i);
    const chunk = text.slice(start, start + otherLen).trim();
    if (chunk) parts.push(chunk);
  }

  const pctShown = Math.round((budget / text.length) * 100);
  return (
    `[SAMPLED DOCUMENT — ${text.length.toLocaleString()} chars total, showing ~${pctShown}% as ${parts.length} ` +
    `evenly-spaced excerpts. "[...]" marks omitted text, NOT a gap in the author's argument.]\n\n` +
    parts.join("\n\n[...]\n\n")
  );
}

export function buildPlanPrompt(input: ResearcherInput): { systemInstruction: string; contents: string } {
  const minSec = 30;
  const maxSec = 60;
  const platform = input.platform ?? "general";

  const systemInstruction = `
You are the planning officer for an AI short-form video research desk.
You do NOT write the video script. You only plan how to mine the source document.

Rules:
1. Prefer fewer high-value claims over exhaustive notes.
2. If source text is < 80 characters or lacks any meaningful idea for a ${minSec}s-${maxSec}s video, set sourceType="too_thin" and skipReason.
3. Identify domain (e.g. "health/nutrition", "software engineering", "finance").
4. If domain is health/finance/legal (YMYL), set riskFlags containing ["ymyl"] and lower maxClaims.

5. EXTRACTION STRATEGY — choose by how much inherent structure the source already has.
   Classify the source first, then pick the matching strategy; do not default out of habit.
   - outline_expand  → the source is ORDERED and self-structuring (numbered outline, clear
     headings, step-by-step guide). The author already sequenced it; follow their order.
   - claim_harvest   → the source is STRUCTURED BUT UNORDERED (fact-dense paper, listicle,
     spec sheet, stats dump). Order doesn't carry meaning; harvest the strongest discrete facts.
   - angle_first     → the source is RICH BUT UNFOCUSED (long essay, meandering blog post,
     op-ed). Several viable stories are tangled together; commit to ONE angle before extracting.
   - full_synthesis  → the source is UNSTRUCTURED (raw transcript, interview, scattered notes).
     No reliable structure to lean on, so the meaning must be rebuilt from scratch.

6. STATE YOUR EXPECTATIONS (they will be checked against the real extraction).
   Fill expectedClaimCount and expectedEvidenceType with what you genuinely predict this
   document will yield. These are a testable hypothesis, not a target to hit — an honest low
   number is far more useful than an optimistic one, because a large mismatch tells the system
   your read of the document was wrong and the strategy needs rethinking.
   - expectedEvidenceType: "statistical" (numbers/data carry the argument), "anecdotal"
     (stories/examples), "conceptual" (ideas/definitions/frameworks), or "mixed".

NOTE ON SAMPLING: if the source is marked as SAMPLED, you are reading evenly-spaced excerpts
from across the whole document, not a truncated opening. Judge density and structure from the
WHOLE spread you were shown — the middle and end excerpts are as representative as the opening.

Respond strictly in JSON matching the ResearchPlan schema.
`;

  const contents = `
TARGET PLATFORM: ${platform}
STYLE HINT: ${input.styleHint ?? "none"}
AUDIENCE HINT: ${input.audienceHint ?? "none"}

SOURCE MATERIAL:
---
${buildStridedSample(input.sourceText, 3000, 5)}
---
`;

  return { systemInstruction, contents };
}

export function buildActPrompt(input: ResearcherInput, plan: ResearchPlan): { systemInstruction: string; contents: string } {
  const platform = input.platform ?? "general";

  const systemInstruction = `
You are ResearcherAgent for an AI short-form video factory.
Mission: Convert SOURCE into a verified ResearchPack that a Scriptwriter can trust.

Non-negotiable rules:
1. GROUNDING (ANTI-HALLUCINATION LAW)
   - Every claim with support="direct" MUST quote a verbatim sourceExcerpt (12 to 240 chars) copied EXACTLY from SOURCE.
   - Use support="inferred" only when inference is mild. Never invent statistics, quotes, proper nouns, or dates absent from SOURCE.
   - Anything you are tempted to invent goes into doNotClaim[] or openQuestions[] instead.

2. ANGLE
   - Pick ONE primaryAngle optimized for short-form retention.
   - retentionHook MUST be 4 to 20 words, open a curiosity gap, and NOT reveal the core answer in the first line.
   - alternateAngles: give 2-3 GENUINELY DIFFERENT takes on the same source — not softer rewordings
     of the primary. Each must change what the video is fundamentally ABOUT (a different audience,
     a different question answered, or a different emotional register), so that if the primary
     angle turns out to be unworkable, an alternate is a real second option rather than a synonym.
     Test: if swapping in an alternate wouldn't noticeably change the finished video, it's too close.

3. SPINE
   - narrativeSpine.beats must tell a complete micro-story.
   - First beat role MUST be "hook". ${getPlatformSpec(platform).requiresCta ? 'Last beat role MUST be "cta".' : 'Last beat is a recap of the key ideas (role "insight"), not a call to action.'}
   - At least one beat role is "insight" or "proof".

4. VISUAL SEEDS & BRIEF
   - visualMotifs: 3-8 concrete, drawable/filmable nouns (e.g. "clay jar", "line chart", "sealed envelope"). Never abstract nouns like "innovation".
   - scriptBrief: 400-900 words of second-person instructions to the Scriptwriter detailing angle, sequence of beats, claims to emphasize, and traps to avoid. Do NOT write dialogue.

Respond strictly in JSON matching the ResearchPack schema.
`;

  const contents = `
PLATFORM: ${platform}
STYLE_HINT: ${input.styleHint ?? "none"}
AUDIENCE_HINT: ${input.audienceHint ?? "none"}

PLAN:
${JSON.stringify(plan, null, 2)}

SOURCE MATERIAL:
---
${input.sourceText.slice(0, 35000)}
---
`;

  return { systemInstruction, contents };
}

export function buildCriticPrompt(pack: ResearchPack, failures: string[], sourceText: string): { systemInstruction: string; contents: string } {
  const systemInstruction = `
You are the Lead Research Critic. Analyze the generated ResearchPack against the source material and validation warnings.

Determine if the pack should be accepted as-is or repaired.
If repair is needed, issue surgical, imperative fix instructions in the issues array.
Respond strictly in JSON matching the ResearchCritique schema.
`;

  const contents = `
VALIDATION WARNINGS:
${failures.join("\n")}

RESEARCH PACK TO EVALUATE:
${JSON.stringify(pack, null, 2)}

SOURCE TEXT SAMPLE:
---
${sourceText.slice(0, 10000)}
---
`;

  return { systemInstruction, contents };
}

export function buildRepairPrompt(
  input: ResearcherInput,
  plan: ResearchPlan,
  failedPack: ResearchPack,
  failures: string[],
  critique?: ResearchCritique,
  strategySwitched = false
): { systemInstruction: string; contents: string } {
  // When the loop has already switched strategy, the previous angle is a known dead end — offer
  // the pack's own alternateAngles as real escape routes instead of asking for the same angle again.
  const alternates = failedPack.alternateAngles ?? [];
  const angleEscapeHatch =
    strategySwitched && alternates.length > 0
      ? `
6. STRATEGY CHANGED — the previous approach failed repeatedly for the same reason, so the current
   primaryAngle ("${failedPack.primaryAngle?.label ?? "unknown"}") is treated as a dead end.
   You SHOULD adopt one of the alternateAngles below if it fits the source better, rather than
   forcing the failed angle to work. Rewrite primaryAngle (label, rationale, retentionHook,
   emotionalTone) around your choice, and re-derive the spine and claims to match it.
   Available alternates:
${alternates.map((a) => `     - ${a.label}: ${a.rationale}`).join("\n")}`
      : "";

  const systemInstruction = `
You are repairing a ResearchPack that failed validation checks.

Strict Repair Directives:
1. Fix ALL listed hard failures.
2. If H_EXCERPT_GROUNDED failed, retag claims to support="inferred" or delete them if the excerpt is missing from SOURCE. Never invent a fake quote.
3. If H_SPINE_ENDS failed, change the first or last beat role exactly as that failure message states.
4. If H_HOOK failed, rewrite retentionHook to be 4-20 words long.
5. Change ONLY what is necessary to clear the failures. Keep topic and valid claims intact.${angleEscapeHatch}

Respond strictly in JSON with the complete corrected ResearchPack matching the schema.
`;

  const contents = `
CURRENT EXTRACTION STRATEGY: ${plan.extractionStrategy}${strategySwitched ? " (RECALIBRATED — the original strategy kept failing)" : ""}

VALIDATION FAILURES TO FIX:
${failures.join("\n")}

CRITIC FIX INSTRUCTIONS:
${critique ? JSON.stringify(critique.issues, null, 2) : "None"}

PREVIOUS FAILED PACK:
${JSON.stringify(failedPack, null, 2)}

SOURCE MATERIAL:
---
${input.sourceText.slice(0, 35000)}
---
`;

  return { systemInstruction, contents };
}
