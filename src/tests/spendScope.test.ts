import test from "node:test";
import assert from "node:assert/strict";

// Caps are read when budgetGuard loads, so set them first. Rupees win over dollars.
process.env.USD_TO_INR_RATE = "100";
process.env.FINANCIAL_MAX_DRAFT_COST_INR = "50";   // $0.50
process.env.FINANCIAL_MAX_DRAFT_COST_USD = "999";  // ignored: _INR is set
process.env.FINANCIAL_MAX_TOPIC_RUN_COST_INR = "300"; // $3.00

/* eslint-disable @typescript-eslint/no-var-requires */
const { checkSpend, topicRunCapUsd, recordChatUsage, recordGeminiUsage } =
  require("../core/budgetGuard") as typeof import("../core/budgetGuard");
const { withSpendScope } = require("../core/spendScope") as typeof import("../core/spendScope");
const { financialLedger } = require("../core/financialLedger") as typeof import("../core/financialLedger");
/* eslint-enable @typescript-eslint/no-var-requires */

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

test("caps can be given in rupees", () => {
  const draftId = uniq("inr");
  assert.doesNotThrow(() => checkSpend("t", draftId, 0.49));
  assert.throws(() => checkSpend("t", draftId, 0.51), /BUDGET_CAP_EXCEEDED/);
  assert.equal(topicRunCapUsd(), 3);
});

test("a scope charges unattributed records to itself and applies its own cap", async () => {
  const id = uniq("topic");
  await withSpendScope({ id, maxUsd: topicRunCapUsd() }, async () => {
    // $2 is over the $0.50 draft cap but inside the $3 run cap.
    assert.doesNotThrow(() => checkSpend("xai.video", undefined, 2));
    await new Promise((r) => setImmediate(r)); // survives an await
    financialLedger.record({
      agentName: "videoRenderer", provider: "xai", action: "clip",
      modelOrAction: "grok-imagine-video-1.5", unitsUsed: 30, unitType: "seconds",
    }); // 30 s x $0.08 = $2.40
    assert.throws(() => checkSpend("xai.video", undefined, 1), /BUDGET_CAP_EXCEEDED/);
  });
  const rows = financialLedger.getTransactionsByDraft(id);
  assert.equal(rows.length, 1);
  assert.ok(Math.abs(rows[0].totalCostUsd - 2.4) < 1e-9);
});

test("an explicit draft inside a scope keeps the draft cap", async () => {
  await withSpendScope({ id: uniq("topic"), maxUsd: 100 }, async () => {
    assert.throws(() => checkSpend("t", uniq("draft"), 0.6), /BUDGET_CAP_EXCEEDED/);
  });
});

test("usage recorders write input and output rows", async () => {
  const id = uniq("usage");
  await withSpendScope({ id }, async () => {
    recordChatUsage("xai", "grok-4.3", { prompt_tokens: 1000, completion_tokens: 500 }, "researcher", "r");
    recordGeminiUsage("gemini-2.5-flash", { promptTokenCount: 10, candidatesTokenCount: 0 }, "system", "g");
    recordChatUsage("xai", "grok-4.3", undefined, "researcher", "r");
  });
  const rows = financialLedger.getTransactionsByDraft(id);
  assert.deepEqual(rows.map((r) => r.modelOrAction).sort(), [
    "gemini-2.5-flash:input", "grok-4.3:input", "grok-4.3:output",
  ]);
});
