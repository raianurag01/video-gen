import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../core/sqlite";
import * as gemini from "../core/gemini";
import { callGemini } from "../core/geminiRetry";
import { BudgetGuard } from "../core/budgetGuard";
import { financialLedger, LedgerWriteError } from "../core/financialLedger";

/** Makes every financial_ledger INSERT throw, as a full disk or locked DB would. */
function breakLedgerInserts(): () => void {
  const realPrepare = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => {
    if (/INSERT INTO financial_ledger/.test(sql)) {
      return { run: () => { throw new Error("SQLITE_FULL: database or disk is full"); } };
    }
    return realPrepare(sql);
  };
  return () => { (db as any).prepare = realPrepare; };
}

test("a failed ledger insert throws instead of being swallowed", (t) => {
  t.after(breakLedgerInserts());
  assert.throws(
    () => financialLedger.record({
      agentName: "voice", provider: "elevenlabs", action: "tts_convert",
      modelOrAction: "tts", unitsUsed: 100, unitType: "characters",
    }),
    LedgerWriteError
  );
});

test("a failed ledger insert stops the Gemini call, and it is not retried", async (t) => {
  t.after(breakLedgerInserts());
  let calls = 0;
  const realClient = gemini.getGeminiClient;
  (gemini as any).getGeminiClient = () => ({
    models: {
      generateContent: async () => {
        calls++;
        return { text: '{"ok":true}', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } };
      },
    },
  });
  t.after(() => { (gemini as any).getGeminiClient = realClient; });

  await assert.rejects(callGemini({ contents: "hi", maxRetries: 2 }), LedgerWriteError);
  assert.equal(calls, 1, "an unrecorded call must not be retried");
});

test("a malformed cap refuses to start", async (t) => {
  for (const bad of ["$5", "1,50", "-1", "abc"]) {
    await t.test(`FINANCIAL_MAX_DRAFT_COST_USD="${bad}"`, () => {
      const saved = process.env.FINANCIAL_MAX_DRAFT_COST_USD;
      process.env.FINANCIAL_MAX_DRAFT_COST_USD = bad;
      try {
        assert.throws(() => new BudgetGuard(), /FINANCIAL_MAX_DRAFT_COST_USD must be a plain non-negative number/);
      } finally {
        if (saved === undefined) delete process.env.FINANCIAL_MAX_DRAFT_COST_USD;
        else process.env.FINANCIAL_MAX_DRAFT_COST_USD = saved;
      }
    });
  }
  await t.test("a plain number is accepted", () => {
    process.env.FINANCIAL_MAX_DAILY_COST_USD = "5";
    try { assert.doesNotThrow(() => new BudgetGuard()); }
    finally { delete process.env.FINANCIAL_MAX_DAILY_COST_USD; }
  });
});
