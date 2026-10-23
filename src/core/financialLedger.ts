import path from "path";
import { logger } from "./logger";
import { pricingCatalog, ProviderRateConfig } from "./pricingCatalog";

import { db } from "./sqlite";
import { currentSpendScope } from "./spendScope";

// Initialize financial database tables
db.exec(`
  CREATE TABLE IF NOT EXISTS financial_ledger (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    draftId TEXT,
    jobId TEXT,
    agentName TEXT NOT NULL,
    provider TEXT NOT NULL,
    action TEXT NOT NULL,
    modelOrAction TEXT NOT NULL,
    unitsUsed REAL NOT NULL,
    unitType TEXT NOT NULL,
    unitPriceUsd REAL NOT NULL,
    totalCostUsd REAL NOT NULL,
    isRepair INTEGER NOT NULL DEFAULT 0,
    isUnregistered INTEGER NOT NULL DEFAULT 0,
    metadataJson TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_ledger_draftId ON financial_ledger(draftId);
  CREATE INDEX IF NOT EXISTS idx_ledger_agentName ON financial_ledger(agentName);
  CREATE INDEX IF NOT EXISTS idx_ledger_provider ON financial_ledger(provider);
  CREATE INDEX IF NOT EXISTS idx_ledger_timestamp ON financial_ledger(timestamp);

  CREATE TABLE IF NOT EXISTS custom_pricing_rates (
    key TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    modelOrAction TEXT NOT NULL,
    unitType TEXT NOT NULL,
    pricePerUnitUsd REAL NOT NULL,
    displayName TEXT,
    notes TEXT,
    updatedAt TEXT NOT NULL
  );
`);

export type AgentCategory = 'researcher' | 'scriptWriter' | 'styleDirector' | 'videoRenderer' | 'voice' | 'imageGen' | 'system';

export interface FinancialTransactionInput {
  draftId?: string;
  jobId?: string;
  agentName: AgentCategory;
  provider: string;
  action: string;
  modelOrAction: string;
  unitsUsed: number;
  unitType?: 'input_tokens' | 'output_tokens' | 'characters' | 'images' | 'seconds' | 'credits' | 'requests';
  isRepair?: boolean;
  metadata?: Record<string, any>;
}

export interface FinancialTransactionRecord extends FinancialTransactionInput {
  id: string;
  timestamp: string;
  unitType: 'input_tokens' | 'output_tokens' | 'characters' | 'images' | 'seconds' | 'credits' | 'requests';
  unitPriceUsd: number;
  totalCostUsd: number;
  totalCostInr: number;
  isRepair: boolean;
  isUnregistered: boolean;
}

/**
 * A paid call whose cost could not be written to the ledger. The caps read the
 * ledger, so an unrecorded call is invisible to them: fail instead of continuing.
 */
export class LedgerWriteError extends Error {
  constructor(cause: unknown) {
    super(`Financial ledger write failed; refusing to continue unmetered spend: ${(cause as Error)?.message ?? cause}`);
    this.name = "LedgerWriteError";
  }
}

export class FinancialLedger {
  constructor() {
    this.loadCustomRatesFromDb();
  }

  /**
   * Load any dynamically registered rates stored in SQLite into pricingCatalog
   */
  private loadCustomRatesFromDb(): void {
    try {
      const rows = db.prepare("SELECT * FROM custom_pricing_rates").all() as any[];
      for (const row of rows) {
        pricingCatalog.registerRate({
          provider: row.provider,
          modelOrAction: row.modelOrAction,
          unitType: row.unitType,
          pricePerUnitUsd: row.pricePerUnitUsd,
          displayName: row.displayName,
          notes: row.notes,
        });
      }
      if (rows.length > 0) {
        logger.info({ count: rows.length }, "Loaded dynamic pricing rates from database");
      }
    } catch (err) {
      logger.error({ err }, "Failed to load custom pricing rates from database");
    }
  }

  /**
   * Record a financial transaction into the ledger
   */
  public record(input: FinancialTransactionInput): FinancialTransactionRecord {
    if (!input.draftId) {
      const scope = currentSpendScope();
      if (scope) input = { ...input, draftId: scope.id };
    }
    const id = `tx_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const timestamp = new Date().toISOString();

    const calculation = pricingCatalog.calculateCost(
      input.provider,
      input.modelOrAction,
      input.unitsUsed
    );

    const unitType = input.unitType || calculation.rateUsed.unitType;
    const isRepair = input.isRepair ?? false;
    const isUnregistered = calculation.isUnregistered;

    const record: FinancialTransactionRecord = {
      ...input,
      id,
      timestamp,
      unitType,
      unitPriceUsd: calculation.rateUsed.pricePerUnitUsd,
      totalCostUsd: calculation.costUsd,
      totalCostInr: calculation.costInr,
      isRepair,
      isUnregistered,
    };

    try {
      db.prepare(`
        INSERT INTO financial_ledger (
          id, timestamp, draftId, jobId, agentName, provider, action, modelOrAction,
          unitsUsed, unitType, unitPriceUsd, totalCostUsd, isRepair, isUnregistered, metadataJson
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `).run(
        id,
        timestamp,
        input.draftId || null,
        input.jobId || null,
        input.agentName,
        input.provider,
        input.action,
        input.modelOrAction,
        input.unitsUsed,
        unitType,
        record.unitPriceUsd,
        record.totalCostUsd,
        isRepair ? 1 : 0,
        isUnregistered ? 1 : 0,
        input.metadata ? JSON.stringify(input.metadata) : null
      );

      logger.debug(
        { id, agentName: input.agentName, provider: input.provider, totalCostUsd: record.totalCostUsd },
        "Recorded financial transaction"
      );
    } catch (err) {
      logger.error({ err, input }, "Failed to insert transaction into financial ledger");
      throw new LedgerWriteError(err);
    }

    return record;
  }

  /**
   * Register a new pricing rate dynamically and store in SQLite
   */
  public registerPricingRate(rate: ProviderRateConfig): void {
    pricingCatalog.registerRate(rate);
    const key = `${rate.provider.toLowerCase()}:${rate.modelOrAction.toLowerCase()}`;
    const updatedAt = new Date().toISOString();

    db.prepare(`
      INSERT INTO custom_pricing_rates (key, provider, modelOrAction, unitType, pricePerUnitUsd, displayName, notes, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        unitType = excluded.unitType,
        pricePerUnitUsd = excluded.pricePerUnitUsd,
        displayName = excluded.displayName,
        notes = excluded.notes,
        updatedAt = excluded.updatedAt
    `).run(
      key,
      rate.provider,
      rate.modelOrAction,
      rate.unitType,
      rate.pricePerUnitUsd,
      rate.displayName || null,
      rate.notes || null,
      updatedAt
    );
  }

  /**
   * Retroactively recalculate cost for previously unregistered transactions
   */
  public recalculateUnregistered(provider: string, modelOrAction: string): number {
    const rate = pricingCatalog.getRate(provider, modelOrAction);
    if (!rate) return 0;

    const rows = db.prepare(`
      SELECT id, unitsUsed FROM financial_ledger
      WHERE provider = ? AND modelOrAction = ? AND isUnregistered = 1
    `).all(provider, modelOrAction) as any[];

    let updatedCount = 0;
    const updateStmt = db.prepare(`
      UPDATE financial_ledger SET
        unitPriceUsd = ?,
        totalCostUsd = ?,
        isUnregistered = 0
      WHERE id = ?
    `);

    db.transaction(() => {
      for (const row of rows) {
        const newCost = row.unitsUsed * rate.pricePerUnitUsd;
        updateStmt.run(rate.pricePerUnitUsd, newCost, row.id);
        updatedCount++;
      }
    })();

    logger.info({ provider, modelOrAction, updatedCount }, "Retroactively updated unregistered transactions");
    return updatedCount;
  }

  /**
   * Fetch itemized transactions for a given draftId
   */
  public getTransactionsByDraft(draftId: string): FinancialTransactionRecord[] {
    const rows = db.prepare("SELECT * FROM financial_ledger WHERE draftId = ? ORDER BY timestamp ASC").all(draftId) as any[];
    return rows.map(this.mapRowToRecord);
  }

  /**
   * Query transactions with optional filters and pagination
   */
  public getTransactions(filter: {
    limit?: number;
    offset?: number;
    agentName?: string;
    provider?: string;
    draftId?: string;
    isRepairOnly?: boolean;
    isUnregisteredOnly?: boolean;
  } = {}): { records: FinancialTransactionRecord[]; total: number } {
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;

    const conditions: string[] = [];
    const params: any[] = [];

    if (filter.agentName) {
      conditions.push("agentName = ?");
      params.push(filter.agentName);
    }
    if (filter.provider) {
      conditions.push("provider = ?");
      params.push(filter.provider);
    }
    if (filter.draftId) {
      conditions.push("draftId = ?");
      params.push(filter.draftId);
    }
    if (filter.isRepairOnly) {
      conditions.push("isRepair = 1");
    }
    if (filter.isUnregisteredOnly) {
      conditions.push("isUnregistered = 1");
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRow = db.prepare(`SELECT COUNT(*) as total FROM financial_ledger ${whereClause}`).get(...params) as any;
    const rows = db.prepare(`SELECT * FROM financial_ledger ${whereClause} ORDER BY timestamp DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as any[];

    return {
      records: rows.map(this.mapRowToRecord),
      total: countRow?.total ?? 0,
    };
  }

  private mapRowToRecord(row: any): FinancialTransactionRecord {
    const { USD_TO_INR_RATE } = require("./pricingCatalog");
    const totalCostUsd = row.totalCostUsd ?? 0;
    return {
      id: row.id,
      timestamp: row.timestamp,
      draftId: row.draftId || undefined,
      jobId: row.jobId || undefined,
      agentName: row.agentName,
      provider: row.provider,
      action: row.action,
      modelOrAction: row.modelOrAction,
      unitsUsed: row.unitsUsed,
      unitType: row.unitType,
      unitPriceUsd: row.unitPriceUsd,
      totalCostUsd,
      totalCostInr: totalCostUsd * USD_TO_INR_RATE,
      isRepair: row.isRepair === 1,
      isUnregistered: row.isUnregistered === 1,
      metadata: row.metadataJson ? JSON.parse(row.metadataJson) : undefined,
    };
  }
}

export const financialLedger = new FinancialLedger();
