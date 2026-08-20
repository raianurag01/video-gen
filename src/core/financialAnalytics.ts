import Database from "better-sqlite3";
import path from "path";
import { financialLedger, FinancialTransactionRecord } from "./financialLedger";
import { USD_TO_INR_RATE } from "./pricingCatalog";

const DB_FILE = path.resolve(__dirname, "../../src/test/app.db");
const db = new Database(DB_FILE);

export interface FinancialSummary {
  totalSpendUsd: number;
  totalSpendInr: number;
  totalTransactions: number;
  avgCostPerDraftUsd: number;
  avgCostPerDraftInr: number;
  avgCostPerVideoSecondUsd: number;
  avgCostPerVideoSecondInr: number;
  totalRepairSpendUsd: number;
  totalRepairSpendInr: number;
  repairSpendPercentage: number;
  unregisteredCount: number;
  unregisteredFallbackSpendUsd: number;
  unregisteredFallbackSpendInr: number;
  agentSpendBreakdown: Array<{ agentName: string; totalCostUsd: number; totalCostInr: number; percentage: number }>;
  providerSpendBreakdown: Array<{ provider: string; totalCostUsd: number; totalCostInr: number; percentage: number }>;
  recentTransactions: FinancialTransactionRecord[];
}

export interface DraftFinancialDetails {
  draftId: string;
  totalCostUsd: number;
  totalCostInr: number;
  totalTransactions: number;
  repairCostUsd: number;
  repairCostInr: number;
  itemizedByAgent: Array<{ agentName: string; costUsd: number; costInr: number }>;
  itemizedByProvider: Array<{ provider: string; costUsd: number; costInr: number }>;
  timeline: FinancialTransactionRecord[];
}

export class FinancialAnalyticsEngine {
  /**
   * Computes platform-wide financial summary metrics in USD and INR (₹)
   */
  public getSummary(): FinancialSummary {
    const totalRow = db.prepare(`
      SELECT 
        COALESCE(SUM(totalCostUsd), 0) as totalSpend,
        COUNT(*) as totalTx
      FROM financial_ledger
    `).get() as any;

    const totalSpendUsd = totalRow?.totalSpend ?? 0;
    const totalSpendInr = totalSpendUsd * USD_TO_INR_RATE;
    const totalTransactions = totalRow?.totalTx ?? 0;

    // Draft count and average cost per draft
    const draftCountRow = db.prepare(`
      SELECT COUNT(DISTINCT draftId) as draftCount FROM financial_ledger WHERE draftId IS NOT NULL
    `).get() as any;
    const draftCount = draftCountRow?.draftCount ?? 0;
    const avgCostPerDraftUsd = draftCount > 0 ? totalSpendUsd / draftCount : 0;
    const avgCostPerDraftInr = avgCostPerDraftUsd * USD_TO_INR_RATE;

    // Repair cost computation
    const repairRow = db.prepare(`
      SELECT COALESCE(SUM(totalCostUsd), 0) as repairSpend FROM financial_ledger WHERE isRepair = 1
    `).get() as any;
    const totalRepairSpendUsd = repairRow?.repairSpend ?? 0;
    const totalRepairSpendInr = totalRepairSpendUsd * USD_TO_INR_RATE;
    const repairSpendPercentage = totalSpendUsd > 0 ? (totalRepairSpendUsd / totalSpendUsd) * 100 : 0;

    // Unregistered provider usage metrics
    const unregRow = db.prepare(`
      SELECT 
        COUNT(*) as unregCount,
        COALESCE(SUM(totalCostUsd), 0) as unregSpend
      FROM financial_ledger WHERE isUnregistered = 1
    `).get() as any;
    const unregisteredCount = unregRow?.unregCount ?? 0;
    const unregisteredFallbackSpendUsd = unregRow?.unregSpend ?? 0;
    const unregisteredFallbackSpendInr = unregisteredFallbackSpendUsd * USD_TO_INR_RATE;

    // Agent breakdown
    const agentRows = db.prepare(`
      SELECT agentName, COALESCE(SUM(totalCostUsd), 0) as totalCost
      FROM financial_ledger
      GROUP BY agentName
      ORDER BY totalCost DESC
    `).all() as any[];

    const agentSpendBreakdown = agentRows.map((r) => ({
      agentName: r.agentName,
      totalCostUsd: r.totalCost,
      totalCostInr: r.totalCost * USD_TO_INR_RATE,
      percentage: totalSpendUsd > 0 ? (r.totalCost / totalSpendUsd) * 100 : 0,
    }));

    // Provider breakdown
    const providerRows = db.prepare(`
      SELECT provider, COALESCE(SUM(totalCostUsd), 0) as totalCost
      FROM financial_ledger
      GROUP BY provider
      ORDER BY totalCost DESC
    `).all() as any[];

    const providerSpendBreakdown = providerRows.map((r) => ({
      provider: r.provider,
      totalCostUsd: r.totalCost,
      totalCostInr: r.totalCost * USD_TO_INR_RATE,
      percentage: totalSpendUsd > 0 ? (r.totalCost / totalSpendUsd) * 100 : 0,
    }));

    // Average cost per video second (derived from audio/render seconds logged)
    const renderSecRow = db.prepare(`
      SELECT COALESCE(SUM(unitsUsed), 0) as totalSec FROM financial_ledger 
      WHERE unitType = 'seconds' AND action LIKE '%render%'
    `).get() as any;
    const totalRenderSeconds = renderSecRow?.totalSec ?? 0;
    const avgCostPerVideoSecondUsd = totalRenderSeconds > 0 ? totalSpendUsd / totalRenderSeconds : 0.012;
    const avgCostPerVideoSecondInr = avgCostPerVideoSecondUsd * USD_TO_INR_RATE;

    // Recent 10 transactions
    const { records: recentTransactions } = financialLedger.getTransactions({ limit: 10 });

    return {
      totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
      totalSpendInr: Number(totalSpendInr.toFixed(2)),
      totalTransactions,
      avgCostPerDraftUsd: Number(avgCostPerDraftUsd.toFixed(4)),
      avgCostPerDraftInr: Number(avgCostPerDraftInr.toFixed(2)),
      avgCostPerVideoSecondUsd: Number(avgCostPerVideoSecondUsd.toFixed(4)),
      avgCostPerVideoSecondInr: Number(avgCostPerVideoSecondInr.toFixed(2)),
      totalRepairSpendUsd: Number(totalRepairSpendUsd.toFixed(4)),
      totalRepairSpendInr: Number(totalRepairSpendInr.toFixed(2)),
      repairSpendPercentage: Number(repairSpendPercentage.toFixed(2)),
      unregisteredCount,
      unregisteredFallbackSpendUsd: Number(unregisteredFallbackSpendUsd.toFixed(4)),
      unregisteredFallbackSpendInr: Number(unregisteredFallbackSpendInr.toFixed(2)),
      agentSpendBreakdown,
      providerSpendBreakdown,
      recentTransactions,
    };
  }

  /**
   * Returns itemized financial breakdown for a specific draft
   */
  public getDraftCostDetails(draftId: string): DraftFinancialDetails {
    const timeline = financialLedger.getTransactionsByDraft(draftId);

    const totalCostUsd = timeline.reduce((acc, tx) => acc + tx.totalCostUsd, 0);
    const totalCostInr = totalCostUsd * USD_TO_INR_RATE;
    const repairCostUsd = timeline.filter((tx) => tx.isRepair).reduce((acc, tx) => acc + tx.totalCostUsd, 0);
    const repairCostInr = repairCostUsd * USD_TO_INR_RATE;

    const agentMap = new Map<string, number>();
    const providerMap = new Map<string, number>();

    for (const tx of timeline) {
      agentMap.set(tx.agentName, (agentMap.get(tx.agentName) ?? 0) + tx.totalCostUsd);
      providerMap.set(tx.provider, (providerMap.get(tx.provider) ?? 0) + tx.totalCostUsd);
    }

    const itemizedByAgent = Array.from(agentMap.entries()).map(([agentName, costUsd]) => ({
      agentName,
      costUsd: Number(costUsd.toFixed(4)),
      costInr: Number((costUsd * USD_TO_INR_RATE).toFixed(2)),
    }));

    const itemizedByProvider = Array.from(providerMap.entries()).map(([provider, costUsd]) => ({
      provider,
      costUsd: Number(costUsd.toFixed(4)),
      costInr: Number((costUsd * USD_TO_INR_RATE).toFixed(2)),
    }));

    return {
      draftId,
      totalCostUsd: Number(totalCostUsd.toFixed(4)),
      totalCostInr: Number(totalCostInr.toFixed(2)),
      totalTransactions: timeline.length,
      repairCostUsd: Number(repairCostUsd.toFixed(4)),
      repairCostInr: Number(repairCostInr.toFixed(2)),
      itemizedByAgent,
      itemizedByProvider,
      timeline,
    };
  }

  /**
   * List unregistered providers/models detected in transactions
   */
  public getUnregisteredSummary(): Array<{ provider: string; modelOrAction: string; count: number; fallbackSpendUsd: number; fallbackSpendInr: number }> {
    const rows = db.prepare(`
      SELECT provider, modelOrAction, COUNT(*) as count, COALESCE(SUM(totalCostUsd), 0) as fallbackSpend
      FROM financial_ledger
      WHERE isUnregistered = 1
      GROUP BY provider, modelOrAction
    `).all() as any[];

    return rows.map((r) => ({
      provider: r.provider,
      modelOrAction: r.modelOrAction,
      count: r.count,
      fallbackSpendUsd: Number(r.fallbackSpend.toFixed(4)),
      fallbackSpendInr: Number((r.fallbackSpend * USD_TO_INR_RATE).toFixed(2)),
    }));
  }
}

export const financialAnalytics = new FinancialAnalyticsEngine();
