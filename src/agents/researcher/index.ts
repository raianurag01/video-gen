import { callGemini } from "../../core/geminiRetry";
import { logger } from "../../core/logger";
import { budgetGuard } from "../../core/budgetGuard";
import {
  ResearcherInput,
  ResearchPlan,
  ResearchPlanSchema,
  ResearchPack,
  ResearchPackSchema,
  ResearchCritique,
  ResearchCritiqueSchema,
  WebContext,
} from "./schemas";
import { buildPlanPrompt, buildActPrompt, buildCriticPrompt, buildRepairPrompt } from "./prompts";
import { validateResearchPack, detectFrameMismatch, VerificationResult } from "./validators";
import { fetchWebContext } from "./webContext";

// Which strategy to fall back to when the current one keeps producing the same failure. Retrying
// an approach that already failed twice for the same reason just burns tokens on the same answer;
// these pairings move to the strategy with the most different assumptions about the source.
const STRATEGY_FALLBACK: Record<string, ResearchPlan["extractionStrategy"]> = {
  claim_harvest: "angle_first",     // few harvestable facts → commit to a story instead
  outline_expand: "full_synthesis", // the "structure" wasn't real → rebuild meaning from scratch
  angle_first: "claim_harvest",     // no single angle held → fall back to discrete facts
  full_synthesis: "angle_first",    // synthesis too diffuse → force one angle
};

/** Groups failure codes by their prefix (H_EXCERPT_GROUNDED: claim 'c1'... → H_EXCERPT_GROUNDED). */
function failureCodes(failures: string[]): string[] {
  return failures.map((f) => f.split(":")[0].trim());
}

export interface AgentContext {
  draftId?: string;
  maxRepairs?: number;
  enableCritic?: boolean;
  // Opt-in, off by default. Live web-search context runs alongside verify/critique/repair (see
  // Stage 2 below) so it never adds latency to the verified pipeline — it just needs to finish
  // before EMIT. A failure or timeout here degrades to null, never blocks the real pack.
  enableWebGrounding?: boolean;
}

export interface ResearcherResult {
  status: "ok" | "degraded" | "failed";
  pack: ResearchPack | null;
  plan: ResearchPlan | null;
  verification: VerificationResult | null;
  repairs: Array<{ attempt: number; hardFailures: string[]; critique?: ResearchCritique }>;
  webContext: WebContext | null;
  error?: string;
}

export class ResearcherAgent {
  /**
   * Main lifecycle runner enforcing plan -> act -> verify -> improve -> emit
   */
  public async run(input: ResearcherInput, ctx: AgentContext = {}): Promise<ResearcherResult> {
    const draftId = ctx.draftId;
    const maxRepairs = ctx.maxRepairs ?? 2;
    const enableCritic = ctx.enableCritic ?? true;

    // Preflight Budget Check
    budgetGuard.assertBudget(draftId, 0.05);

    // Sanitize source text
    const sourceText = input.sourceText?.trim() ?? "";
    if (sourceText.length < 80) {
      return {
        status: "failed",
        pack: null,
        plan: null,
        verification: null,
        repairs: [],
        webContext: null,
        error: "Source material is too short (< 80 characters) for video research.",
      };
    }

    // ── STAGE 1: PLAN ──
    logger.info({ draftId, textLen: sourceText.length }, "ResearcherAgent [Stage 1: PLAN] initiated");
    const planPrompt = buildPlanPrompt(input);
    // `let`, not `const`: the recalibration trigger in Stage 4 can switch extractionStrategy when
    // the original one keeps failing for the same reason.
    let plan = await callGemini<ResearchPlan>(
      {
        contents: planPrompt.contents,
        systemInstruction: planPrompt.systemInstruction,
        draftId,
        agentName: "researcher",
        action: "plan_extraction",
      },
      ResearchPlanSchema
    );

    if (plan.sourceType === "too_thin") {
      logger.warn({ skipReason: plan.skipReason }, "ResearcherAgent plan flagged source as too thin");
      return {
        status: "failed",
        pack: null,
        plan,
        verification: null,
        repairs: [],
        webContext: null,
        error: plan.skipReason || "Source text was flagged as too thin for video research.",
      };
    }

    // Remembered so the recalibration trigger can tell whether it has already switched once.
    const initialStrategy = plan.extractionStrategy;

    // ── STAGE 2: ACT ──
    logger.info({ draftId, strategy: plan.extractionStrategy }, "ResearcherAgent [Stage 2: ACT] extracting ResearchPack");
    const actPrompt = buildActPrompt(input, plan);
    let pack = await callGemini<ResearchPack>(
      {
        contents: actPrompt.contents,
        systemInstruction: actPrompt.systemInstruction,
        draftId,
        agentName: "researcher",
        action: "act_extraction",
      },
      ResearchPackSchema
    );

    // Kick off (never await here) the optional live web-search context as soon as a topic
    // exists. It overlaps with verify/critique/repair below and is only awaited at EMIT, so it
    // adds zero latency to the verified pipeline in the common case where repair takes a beat.
    const webContextPromise: Promise<WebContext | null> = ctx.enableWebGrounding
      ? fetchWebContext(pack.topic, draftId)
      : Promise.resolve(null);

    // ── STAGE 3: VERIFY (Layer A: Pure Deterministic Check) ──
    logger.info({ draftId }, "ResearcherAgent [Stage 3: VERIFY] running anti-hallucination & structure validators");
    let verification = validateResearchPack(pack, sourceText, plan, input.platform);

    let critique: ResearchCritique | undefined = undefined;
    if (enableCritic && verification.score < 0.75) {
      logger.info({ draftId, score: verification.score }, "ResearcherAgent running Layer B LLM Critic pass");
      try {
        const criticPrompt = buildCriticPrompt(pack, verification.hardFailures.concat(verification.softWarnings), sourceText);
        critique = await callGemini<ResearchCritique>(
          {
            contents: criticPrompt.contents,
            systemInstruction: criticPrompt.systemInstruction,
            draftId,
            agentName: "researcher",
            action: "critic_pass",
          },
          ResearchCritiqueSchema
        );
      } catch (err) {
        logger.warn({ err }, "Critic pass failed; continuing with Layer A verification result");
      }
    }

    const repairs: Array<{ attempt: number; hardFailures: string[]; critique?: ResearchCritique }> = [];

    // Data-frame check: did the document contain what the Planner predicted? A mismatch means the
    // PLAN misread the source, which repair-in-place cannot fix — so it feeds the strategy switch
    // below rather than being treated as a pack-quality failure.
    let frameMismatch = detectFrameMismatch(pack, plan);
    if (frameMismatch) {
      logger.info(
        { draftId, ...frameMismatch, strategy: plan.extractionStrategy },
        "ResearcherAgent frame mismatch — plan's expectation did not hold against the real source"
      );
    }

    // ── STAGE 4: IMPROVE (Repair Loop) ──
    let attempt = 0;
    let previousCodes: string[] = [];
    while ((verification.status === "failed" || critique?.overall === "repair") && attempt < maxRepairs) {
      attempt++;

      // Recalibration trigger: if this attempt is failing for the SAME reasons as the last one,
      // the strategy is the problem, not the wording — repeating it produces the same answer.
      // Switch strategy once (never twice: churning strategies is its own failure mode).
      const currentCodes = failureCodes(verification.hardFailures);
      const repeatedFailure =
        attempt > 1 &&
        currentCodes.length > 0 &&
        currentCodes.every((c) => previousCodes.includes(c));
      const strategySwitched = plan.extractionStrategy !== initialStrategy;

      if ((repeatedFailure || frameMismatch) && !strategySwitched) {
        const nextStrategy = STRATEGY_FALLBACK[plan.extractionStrategy];
        if (nextStrategy) {
          logger.warn(
            {
              draftId,
              from: plan.extractionStrategy,
              to: nextStrategy,
              cause: frameMismatch ? `frame_mismatch:${frameMismatch.reason}` : "repeated_failure",
              codes: currentCodes,
            },
            "ResearcherAgent recalibrating — switching extraction strategy instead of retrying the same one"
          );
          plan = { ...plan, extractionStrategy: nextStrategy };
          frameMismatch = null; // consumed — don't re-trigger on the next iteration
        }
      }
      previousCodes = currentCodes;

      logger.warn(
        { draftId, attempt, hardFailuresCount: verification.hardFailures.length, strategy: plan.extractionStrategy },
        `ResearcherAgent [Stage 4: IMPROVE] repair loop attempt ${attempt}/${maxRepairs}`
      );

      repairs.push({
        attempt,
        hardFailures: [...verification.hardFailures],
        critique,
      });

      const repairPrompt = buildRepairPrompt(
        input,
        plan,
        pack,
        verification.hardFailures,
        critique,
        plan.extractionStrategy !== initialStrategy
      );
      try {
        pack = await callGemini<ResearchPack>(
          {
            contents: repairPrompt.contents,
            systemInstruction: repairPrompt.systemInstruction,
            draftId,
            agentName: "researcher",
            action: `repair_attempt_${attempt}`,
          },
          ResearchPackSchema
        );

        // Re-verify after repair
        verification = validateResearchPack(pack, sourceText, plan, input.platform);
        critique = undefined; // reset critique after repair
      } catch (repairErr) {
        logger.error({ repairErr, attempt }, "Repair attempt failed");
      }
    }

    // ── STAGE 5: EMIT ──
    const webContext = await webContextPromise;

    logger.info(
      { draftId, finalStatus: verification.status, score: verification.score, attempts: attempt, hasWebContext: !!webContext },
      "ResearcherAgent [Stage 5: EMIT] completing research lifecycle"
    );

    return {
      status: verification.status,
      pack: verification.status === "failed" ? null : pack,
      plan,
      verification,
      repairs,
      webContext,
    };
  }
}
