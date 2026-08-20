import Database from "better-sqlite3";
import path from "path";
import { logger } from "./logger";
import { USD_TO_INR_RATE } from "./pricingCatalog";

const DB_FILE = path.resolve(__dirname, "../../src/test/app.db");
const db = new Database(DB_FILE);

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
