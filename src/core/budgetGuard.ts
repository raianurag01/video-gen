import { logger } from "./logger";
import { USD_TO_INR_RATE } from "./pricingCatalog";
import { db } from "./sqlite";
import { currentSpendScope } from "./spendScope";
import { financialLedger, type AgentCategory, type FinancialTransactionInput } from "./financialLedger";

/**
 * A cap from env, in rupees if the _INR variable is set, else dollars.
 * A cap that isn't a plain non-negative number ("$5", "1,50", "-1") is refused:
 * parseFloat would turn it into NaN, and every comparison with NaN is false, so
 * the cap would silently stop capping.
 */
export function capUsd(name: string, fallbackUsd: string): number {
  const inr = process.env[`${name}_INR`];
  const varName = inr ? `${name}_INR` : `${name}_USD`;
  const raw = (inr || process.env[`${name}_USD`] || fallbackUsd).trim();
  const value = Number(raw);
  if (raw === "" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${varName} must be a plain non-negative number (e.g. 1.50), got "${raw}"`);
  }
  return inr ? value / USD_TO_INR_RATE : value;
}

export interface BudgetStatus {
  canProceed: boolean;
  reason?: string;
  draftSpendUsd: number;
  draftSpendInr: number;
  maxDraftSpendUsd: number;
  maxDraftSpendInr: number;
  dailySpendUsd: number;
  dailySpendInr: number;
  maxDailySpendUsd: number;
  maxDailySpendInr: number;
}

export class BudgetGuard {
  private maxPerDraftUsd: number;
  private maxPerDayUsd: number;

  constructor() {
    this.maxPerDraftUsd = capUsd("FINANCIAL_MAX_DRAFT_COST", "1.50");
    this.maxPerDayUsd = capUsd("FINANCIAL_MAX_DAILY_COST", "20.00");
  }

  /**
   * Check if adding `estimatedCostUsd` to a draft will exceed draft or daily spend caps.
   */
  public evaluateBudget(draftId?: string, estimatedCostUsd: number = 0.05, maxPerDraftUsd = this.maxPerDraftUsd): BudgetStatus {
    let draftSpendUsd = 0;
    if (draftId) {
      const draftRow = db.prepare(`
        SELECT COALESCE(SUM(totalCostUsd), 0) as total FROM financial_ledger WHERE draftId = ?
      `).get(draftId) as any;
      draftSpendUsd = draftRow?.total ?? 0;
    }

    const dayRow = db.prepare(`
      SELECT COALESCE(SUM(totalCostUsd), 0) as total FROM financial_ledger 
      WHERE date(timestamp) = date('now')
    `).get() as any;
    const dailySpendUsd = dayRow?.total ?? 0;

    const draftSpendInr = draftSpendUsd * USD_TO_INR_RATE;
    const maxDraftSpendInr = maxPerDraftUsd * USD_TO_INR_RATE;
    const dailySpendInr = dailySpendUsd * USD_TO_INR_RATE;
    const maxDailySpendInr = this.maxPerDayUsd * USD_TO_INR_RATE;

    if (draftId && draftSpendUsd + estimatedCostUsd > maxPerDraftUsd) {
      const reason = `Draft spend cap exceeded (₹${draftSpendInr.toFixed(2)} spent + ₹${(estimatedCostUsd * USD_TO_INR_RATE).toFixed(2)} estimated > ₹${maxDraftSpendInr.toFixed(2)} limit)`;
      logger.warn({ draftId, draftSpendUsd, maxPerDraftUsd: maxPerDraftUsd }, reason);
      return {
        canProceed: false,
        reason,
        draftSpendUsd,
        draftSpendInr,
        maxDraftSpendUsd: maxPerDraftUsd,
        maxDraftSpendInr,
        dailySpendUsd,
        dailySpendInr,
        maxDailySpendUsd: this.maxPerDayUsd,
        maxDailySpendInr,
      };
    }

    if (dailySpendUsd + estimatedCostUsd > this.maxPerDayUsd) {
      const reason = `Daily platform spend cap exceeded (₹${dailySpendInr.toFixed(2)} spent today > ₹${maxDailySpendInr.toFixed(2)} limit)`;
      logger.warn({ dailySpendUsd, maxDailySpendUsd: this.maxPerDayUsd }, reason);
      return {
        canProceed: false,
        reason,
        draftSpendUsd,
        draftSpendInr,
        maxDraftSpendUsd: maxPerDraftUsd,
        maxDraftSpendInr,
        dailySpendUsd,
        dailySpendInr,
        maxDailySpendUsd: this.maxPerDayUsd,
        maxDailySpendInr,
      };
    }

    return {
      canProceed: true,
      draftSpendUsd,
      draftSpendInr,
      maxDraftSpendUsd: maxPerDraftUsd,
      maxDraftSpendInr,
      dailySpendUsd,
      dailySpendInr,
      maxDailySpendUsd: this.maxPerDayUsd,
      maxDailySpendInr,
    };
  }

  /**
   * Helper throwing an error if budget is exceeded
   */
  public assertBudget(draftId?: string, estimatedCostUsd: number = 0.05): void {
    const status = this.evaluateBudget(draftId, estimatedCostUsd);
    if (!status.canProceed) {
      throw new Error(`[BUDGET_CAP_EXCEEDED] ${status.reason}`);
    }
  }
}

export const budgetGuard = new BudgetGuard();

/**
 * The only sanctioned way to make a call that costs money.
 *
 * `assertBudget` had exactly one call site — the researcher — which meant the
 * per-draft cap could not stop TTS, music composition, image generation, vision
 * critique or transcription: the five most expensive things the pipeline does.
 * A ledger that records without enforcing is an accountant, not a guard.
 *
 * Wrapping instead of asserting makes the check impossible to forget: there is
 * no way to reach the provider call except through the gate.
 *
 * `estimateUsd` only has to be the right ORDER OF MAGNITUDE — it is the
 * pre-flight guess. `meter` turns the provider's result into the ledger rows the
 * call actually cost, and the gate writes them, so a paid call cannot run with a
 * cap check and no ledger row. The next call's check reads those rows.
 */
export async function spend<T>(
  label: string,
  draftId: string | undefined,
  estimateUsd: number,
  fn: () => Promise<T>,
  meter: Meter<T>
): Promise<T> {
  checkSpend(label, draftId, estimateUsd);
  const result = await fn();
  if (meter !== METERED_INSIDE) {
    const rows = meter(result);
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      financialLedger.record({ ...row, draftId: row.draftId ?? draftId });
    }
  }
  return result;
}

/** A ledger row for a paid call; `draftId` defaults to the one passed to spend(). */
export type MeterRow = Omit<FinancialTransactionInput, "draftId"> & { draftId?: string };

/**
 * What a paid call cost, from its result. Return [] when the provider billed
 * nothing (e.g. an image call that returned no image).
 */
export type Meter<T> = ((result: T) => MeterRow | MeterRow[]) | typeof METERED_INSIDE;

/**
 * For a `fn` whose provider calls book their own usage as they return (through
 * callGemini or recordGeminiUsage), so that rows aren't written twice.
 */
export const METERED_INSIDE = Symbol("metered-inside");

/**
 * The gate on its own, for call sites that cannot be wrapped in a closure.
 * With no draftId, the active spend scope (see spendScope.ts) supplies the id
 * and its cap; with neither, only the daily cap applies.
 */
export function checkSpend(label: string, draftId: string | undefined, estimateUsd: number): void {
  const scope = currentSpendScope();
  const id = draftId ?? scope?.id;
  const cap = !draftId && scope?.maxUsd !== undefined ? scope.maxUsd : undefined;
  const status = budgetGuard.evaluateBudget(id, estimateUsd, cap);
  if (!status.canProceed) {
    logger.warn({ label, draftId: id, estimateUsd }, "Spend blocked by budget cap");
    throw new Error(`[BUDGET_CAP_EXCEEDED] ${label}: ${status.reason}`);
  }
}

/** Cap for one topic-pipeline run: research, script, narration and video clips. */
export function topicRunCapUsd(): number {
  return capUsd("FINANCIAL_MAX_TOPIC_RUN_COST", "8.00");
}

/** Records the token usage a Gemini response reports (`usageMetadata`). */
export function recordGeminiUsage(
  model: string,
  usage: { promptTokenCount?: number; candidatesTokenCount?: number } | undefined,
  agentName: AgentCategory,
  action: string,
  draftId?: string
): void {
  if (!usage) return;
  const rows: Array<[number | undefined, "input" | "output"]> = [
    [usage.promptTokenCount, "input"],
    [usage.candidatesTokenCount, "output"],
  ];
  for (const [units, kind] of rows) {
    if (!units) continue;
    financialLedger.record({
      draftId, agentName, provider: "gemini", action,
      modelOrAction: `${model}:${kind}`,
      unitsUsed: units,
      unitType: kind === "input" ? "input_tokens" : "output_tokens",
    });
  }
}

/** Records the token usage an OpenAI-compatible (xAI) chat response reports. */
export function recordChatUsage(
  provider: string,
  model: string,
  usage: { prompt_tokens?: number; completion_tokens?: number } | undefined,
  agentName: AgentCategory,
  action: string
): void {
  if (!usage) return;
  const rows: Array<[number | undefined, "input" | "output"]> = [
    [usage.prompt_tokens, "input"],
    [usage.completion_tokens, "output"],
  ];
  for (const [units, kind] of rows) {
    if (!units) continue;
    financialLedger.record({
      agentName, provider, action,
      modelOrAction: `${model}:${kind}`,
      unitsUsed: units,
      unitType: kind === "input" ? "input_tokens" : "output_tokens",
    });
  }
}

/** Rough pre-flight cost estimates, in USD. Deliberately pessimistic. */
export const ESTIMATE = {
  /** ElevenLabs TTS, ~$0.30 per 1k characters on the creator tier. */
  tts: (chars: number) => Math.max(0.002, (chars / 1000) * 0.3),
  /** ElevenLabs Music, billed per request. */
  music: () => 0.15,
  /** Gemini image generation, per image. */
  image: (n = 1) => 0.04 * n,
  /** Gemini vision, per frame examined. */
  vision: (frames: number) => 0.002 * frames,
  /**
   * Ranking stock candidates visually: one call per candidate, and an image is
   * a flat 258 tokens at any resolution (measured against the API, not assumed).
   * At Flash's $0.30/M that is ~$0.00008 per photo before the text prompt.
   */
  rankPhotos: (candidates: number) => 0.0002 * candidates,
  /**
   * HeyGen avatar render, billed per second of finished video.
   *
   * By a wide margin the most expensive call in the pipeline: at $0.10/s a
   * 30-second presenter video is $3.00, roughly Rs 264 — about six times the
   * whole-video budget every other style is held to. It ran ungated.
   */
  heygen: (seconds: number) => 0.10 * Math.max(1, seconds),
  /**
   * One LLM call: the prompt at a pessimistic $3/M tokens, plus a flat
   * allowance for the reply, whose length is unknown until it arrives.
   */
  llm: (promptChars: number) => (promptChars / 4) * 3e-6 + 0.01,
  /** xAI Imagine video, billed per second; $0.08/s is the 1.5 model's rate. */
  xaiVideo: (seconds: number) => 0.08 * Math.max(1, seconds),
  /** Speech-to-text, per minute of audio. */
  transcribe: (seconds: number) => (seconds / 60) * 0.006,
} as const;
