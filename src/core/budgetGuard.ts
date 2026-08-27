import path from "path";
import { logger } from "./logger";
import { USD_TO_INR_RATE } from "./pricingCatalog";

import { db } from "./sqlite";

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
    this.maxPerDraftUsd = parseFloat(process.env.FINANCIAL_MAX_DRAFT_COST_USD ?? "1.50");
    this.maxPerDayUsd = parseFloat(process.env.FINANCIAL_MAX_DAILY_COST_USD ?? "20.00");
  }

  /**
   * Check if adding `estimatedCostUsd` to a draft will exceed draft or daily spend caps.
   */
  public evaluateBudget(draftId?: string, estimatedCostUsd: number = 0.05): BudgetStatus {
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
    const maxDraftSpendInr = this.maxPerDraftUsd * USD_TO_INR_RATE;
    const dailySpendInr = dailySpendUsd * USD_TO_INR_RATE;
    const maxDailySpendInr = this.maxPerDayUsd * USD_TO_INR_RATE;

    if (draftId && draftSpendUsd + estimatedCostUsd > this.maxPerDraftUsd) {
      const reason = `Draft spend cap exceeded (₹${draftSpendInr.toFixed(2)} spent + ₹${(estimatedCostUsd * USD_TO_INR_RATE).toFixed(2)} estimated > ₹${maxDraftSpendInr.toFixed(2)} limit)`;
      logger.warn({ draftId, draftSpendUsd, maxPerDraftUsd: this.maxPerDraftUsd }, reason);
      return {
        canProceed: false,
        reason,
        draftSpendUsd,
        draftSpendInr,
        maxDraftSpendUsd: this.maxPerDraftUsd,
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
        maxDraftSpendUsd: this.maxPerDraftUsd,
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
      maxDraftSpendUsd: this.maxPerDraftUsd,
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
 * pre-flight guess. The real cost is written to the ledger by the callee, and
 * the next call's check reads that.
 */
export async function spend<T>(
  label: string,
  draftId: string | undefined,
  estimateUsd: number,
  fn: () => Promise<T>
): Promise<T> {
  const status = budgetGuard.evaluateBudget(draftId, estimateUsd);
  if (!status.canProceed) {
    logger.warn({ label, draftId, estimateUsd }, "Spend blocked by budget cap");
    throw new Error(`[BUDGET_CAP_EXCEEDED] ${label}: ${status.reason}`);
  }
  return fn();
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
  /** Speech-to-text, per minute of audio. */
  transcribe: (seconds: number) => (seconds / 60) * 0.006,
} as const;
