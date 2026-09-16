import test from "node:test";
import assert from "node:assert/strict";
import { pricingCatalog, ProviderRateConfig } from "../core/pricingCatalog";
import { financialLedger } from "../core/financialLedger";
import { financialAnalytics } from "../core/financialAnalytics";
import { budgetGuard } from "../core/budgetGuard";

test("Financial Engine — Rate Card Lookup", () => {
  const geminiFlashInput = pricingCatalog.getRate("gemini", "gemini-2.5-flash:input");
  assert.notEqual(geminiFlashInput, null);
  assert.equal(geminiFlashInput?.provider, "gemini");

  const cost = pricingCatalog.calculateCost("gemini", "gemini-2.5-flash:input", 1_000_000);
  assert.equal(cost.isUnregistered, false);
  assert.equal(Number(cost.costUsd.toFixed(3)), 0.075);
});

test("Financial Engine — Dynamic Rate Card Registration for Future Services", () => {
  const futureRate: ProviderRateConfig = {
    provider: "future_ai",
    modelOrAction: "video_gen_v1",
    unitType: "seconds",
    pricePerUnitUsd: 0.02,
    displayName: "Future AI Video Generator",
  };

  pricingCatalog.registerRate(futureRate);

  const lookup = pricingCatalog.getRate("future_ai", "video_gen_v1");
  assert.notEqual(lookup, null);
  assert.equal(lookup?.pricePerUnitUsd, 0.02);

  const costCalc = pricingCatalog.calculateCost("future_ai", "video_gen_v1", 10);
  assert.equal(costCalc.isUnregistered, false);
  assert.equal(costCalc.costUsd, 0.20);
});

test("Financial Engine — Unregistered token usage is priced per token, not per request", () => {
  const tokens = pricingCatalog.calculateCost("gemini", "gemini-99-flash:output", 1758);
  assert.equal(tokens.isUnregistered, true);
  assert.equal(tokens.rateUsed.unitType, "output_tokens");
  // Priced at the dearest known output rate — cents, not the ~$8.79 the
  // per-request fallback used to book for this one answer.
  assert.ok(tokens.costUsd > 0 && tokens.costUsd < 0.05, `got $${tokens.costUsd}`);

  const request = pricingCatalog.calculateCost("mystery_ai", "render_job", 10);
  assert.equal(request.isUnregistered, true);
  assert.equal(request.rateUsed.unitType, "requests");
  assert.equal(Number(request.costUsd.toFixed(3)), 0.05);
});

test("Financial Engine — Ledger Recording and COGS Analytics Rollups", () => {
  const testDraftId = `test_draft_${Date.now()}`;

  // Record 1: Scriptwriter LLM call
  financialLedger.record({
    draftId: testDraftId,
    agentName: "scriptWriter",
    provider: "gemini",
    action: "generate_variants",
    modelOrAction: "gemini-2.5-flash:input",
    unitsUsed: 100_000,
    unitType: "input_tokens",
  });

  // Record 2: Voice TTS call
  financialLedger.record({
    draftId: testDraftId,
    agentName: "voice",
    provider: "elevenlabs",
    action: "tts_convert",
    modelOrAction: "tts",
    unitsUsed: 500,
    unitType: "characters",
  });

  // Record 3: Repair attempt
  financialLedger.record({
    draftId: testDraftId,
    agentName: "scriptWriter",
    provider: "gemini",
    action: "repair_variant",
    modelOrAction: "gemini-2.5-flash:output",
    unitsUsed: 50_000,
    unitType: "output_tokens",
    isRepair: true,
  });

  const draftDetails = financialAnalytics.getDraftCostDetails(testDraftId);
  assert.equal(draftDetails.draftId, testDraftId);
  assert.equal(draftDetails.totalTransactions, 3);
  assert.ok(draftDetails.totalCostUsd > 0);
  assert.ok(draftDetails.repairCostUsd > 0);

  const summary = financialAnalytics.getSummary();
  assert.ok(summary.totalSpendUsd > 0);
  assert.ok(summary.totalTransactions >= 3);
});

test("Financial Engine — Unregistered Provider Fallback & Retroactive Recalculation", () => {
  const unregProvider = `unreg_api_${Date.now()}`;
  const unregModel = `mystery_model_${Date.now()}`;

  // Record transaction with unpriced provider
  const rec = financialLedger.record({
    agentName: "system",
    provider: unregProvider,
    action: "mystery_call",
    modelOrAction: unregModel,
    unitsUsed: 5,
    unitType: "requests",
  });

  assert.equal(rec.isUnregistered, true);

  const unregSummary = financialAnalytics.getUnregisteredSummary();
  const match = unregSummary.find((u) => u.provider === unregProvider && u.modelOrAction === unregModel);
  assert.notEqual(match, undefined);

  // Now register rate dynamically
  financialLedger.registerPricingRate({
    provider: unregProvider,
    modelOrAction: unregModel,
    unitType: "requests",
    pricePerUnitUsd: 0.05,
    displayName: "Mystery Model Rate",
  });

  // Retroactively recalculate past calls
  const updatedCount = financialLedger.recalculateUnregistered(unregProvider, unregModel);
  assert.ok(updatedCount >= 1);
});

test("Financial Engine — Budget Guardrails Enforcement", () => {
  const status = budgetGuard.evaluateBudget("draft_test_safe", 0.01);
  assert.equal(status.canProceed, true);

  // Simulate exceeding draft limit
  const statusExceeded = budgetGuard.evaluateBudget("draft_test_safe", 999.0);
  assert.equal(statusExceeded.canProceed, false);
  assert.ok(statusExceeded.reason?.includes("Draft spend cap exceeded"));
});
