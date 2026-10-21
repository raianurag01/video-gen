import { test } from "node:test";
import assert from "node:assert";
import {
  unitPriceInr,
  inr,
  estimateVideoCost,
  compareStacks,
  TYPICAL_SHORT,
  USD_TO_INR_RATE,
  type StackChoice,
} from "../core/costModel";
import { getModelName } from "../core/gemini";
import { pricingCatalog } from "../core/pricingCatalog";
import { ESTIMATE } from "../core/budgetGuard";
import { financialLedger } from "../core/financialLedger";

const base: StackChoice = { tts: "elevenlabs", llm: "gemini-flash", broll: "none", images: "firefly", stt: "none" };

test("currency formatting", async (t) => {
  await t.test("uses rupees, with enough precision for tiny unit costs", () => {
    assert.match(inr(0.0004), /^₹0\.00040$/);
    assert.match(inr(0.5), /^₹0\.500$/);
    assert.match(inr(42.5), /^₹42\.50$/);
    assert.strictEqual(inr(0), "₹0");
  });

  await t.test("groups large amounts the Indian way, not in thousands", () => {
    // 1,00,000 not 100,000 — a lakh reads wrong with western grouping.
    assert.match(inr(100000), /1,00,000/);
  });
});

test("unit prices", async (t) => {
  await t.test("conversion tracks the configured rate", () => {
    // ElevenLabs is $0.15 per 1000 chars.
    const expected = 0.15 * USD_TO_INR_RATE;
    assert.ok(Math.abs(unitPriceInr("elevenlabs", "tts", 1000) - expected) < 0.01);
  });

  await t.test("xAI TTS is an order of magnitude under ElevenLabs", () => {
    const eleven = unitPriceInr("elevenlabs", "tts", 1000);
    const xai = unitPriceInr("xai", "tts", 1000);
    assert.ok(xai * 9 < eleven, `expected ~10x gap, got ${eleven} vs ${xai}`);
  });

  await t.test("Grok 4.3 text costs about the same as the default Gemini model", () => {
    // This used to pin Grok at ~16x Gemini, which was true of the retired
    // 2.5 Flash rate. Against the default model the gap is gone (Grok is dearer
    // in, cheaper out), so the comparison is pinned as it now stands: a catalog
    // change that reopens a big gap should make someone look again.
    for (const kind of ["input", "output"]) {
      const gemini = unitPriceInr("gemini", `${getModelName()}:${kind}`, 1_000_000);
      const grok = unitPriceInr("xai", `grok-4.3:${kind}`, 1_000_000);
      assert.ok(grok < gemini * 2 && gemini < grok * 2, `${kind}: Grok ${grok} vs Gemini ${gemini}`);
    }
  });

  await t.test("STT is priced per second, so short clips cost almost nothing", () => {
    const hour = unitPriceInr("xai", "stt", 3600);
    const tenMin = unitPriceInr("xai", "stt", 600);
    assert.ok(Math.abs(tenMin - hour / 6) < 0.01, "per-second rate should scale linearly");
    assert.ok(unitPriceInr("xai", "stt", 9) < 0.05, "a 9s clip should be effectively free");
  });
});

test("per-video modelling", async (t) => {
  await t.test("a video with no generated media is cheap", () => {
    const c = estimateVideoCost(TYPICAL_SHORT, base);
    assert.ok(c.totalInr < 100, `expected under ₹100, got ${c.totalInr}`);
  });

  await t.test("generated b-roll dominates every other line item", () => {
    const c = estimateVideoCost(TYPICAL_SHORT, { ...base, tts: "xai", broll: "xai-video", images: "xai-image" });
    const broll = c.items.find((i) => i.label.startsWith("B-roll"))!;
    assert.ok(broll.costInr / c.totalInr > 0.8,
      `b-roll should be the overwhelming majority of cost, was ${((broll.costInr / c.totalInr) * 100).toFixed(0)}%`);
  });

  await t.test("swapping TTS alone is a real saving", () => {
    const before = estimateVideoCost(TYPICAL_SHORT, base).totalInr;
    const after = estimateVideoCost(TYPICAL_SHORT, { ...base, tts: "xai" }).totalInr;
    assert.ok(after < before);
    assert.ok(before - after > 10, `saving was only ₹${(before - after).toFixed(2)}`);
  });

  await t.test("generated b-roll breaches the default per-draft budget cap", () => {
    // FINANCIAL_MAX_DRAFT_COST_USD defaults to 1.50, i.e. about ₹130.
    const capInr = 1.5 * USD_TO_INR_RATE;
    const withBroll = estimateVideoCost(TYPICAL_SHORT, { ...base, tts: "xai", broll: "xai-video", images: "xai-image" });
    assert.ok(withBroll.totalInr > capInr,
      "if this ever passes, the cap was raised and the guard should be re-checked");
  });

  await t.test("every line item carries its own quantity and unit", () => {
    const c = estimateVideoCost(TYPICAL_SHORT, { ...base, broll: "xai-video" });
    for (const i of c.items) {
      assert.ok(i.quantity > 0, `${i.label} has no quantity`);
      assert.ok(i.unit.length > 0, `${i.label} has no unit`);
      assert.ok(i.costInr >= 0);
    }
  });
});

test("stack comparison", async (t) => {
  await t.test("scales to the numbers a decision is made on", () => {
    const [only] = compareStacks(TYPICAL_SHORT, [{ label: "x", stack: base }], 30);
    assert.strictEqual(only.perHundredVideosInr, only.perVideoInr * 100);
    assert.strictEqual(only.perMonthInr, only.perVideoInr * 30);
  });

  await t.test("moving agents to Grok makes a video dearer, not cheaper", () => {
    const [gem, grok] = compareStacks(TYPICAL_SHORT, [
      { label: "gemini", stack: { ...base, tts: "xai", broll: "xai-video" } },
      { label: "grok", stack: { ...base, tts: "xai", broll: "xai-video", llm: "grok-4.6" } },
    ]);
    assert.ok(grok.perVideoInr > gem.perVideoInr);
  });
});

test("estimates come from the catalog, at the default model's rate", async (t) => {
  const model = getModelName();
  const input = pricingCatalog.getRate("gemini", `${model}:input`);
  const output = pricingCatalog.getRate("gemini", `${model}:output`);

  await t.test("the default model is priced in the catalog", () => {
    assert.ok(input && output, `no catalog rate for the default model ${model}`);
  });

  await t.test("an LLM estimate is the prompt plus a reply allowance at that rate", () => {
    const expected = (40_000 / 4) * input!.pricePerUnitUsd + 4000 * output!.pricePerUnitUsd;
    assert.ok(Math.abs(ESTIMATE.llm(40_000) - expected) < 1e-12);
  });

  await t.test("TTS is estimated at the rate the ledger books", () => {
    const rate = pricingCatalog.getRate("elevenlabs", "tts")!.pricePerUnitUsd;
    assert.ok(Math.abs(ESTIMATE.tts(10_000) - 10_000 * rate) < 1e-12);
  });
});

test("a promotional rate falls back to list price after its validUntil date", async (t) => {
  const key = "gemini-3.6-flash:output";
  await t.test("on the last promotional day, the promo price applies", () => {
    const rate = pricingCatalog.getRate("gemini", key, new Date("2026-12-31T23:59:59Z"))!;
    assert.strictEqual(rate.pricePerUnitUsd, 3.75 / 1_000_000);
  });

  await t.test("with the clock at 2027-01-02, the ledger books the list price", (st) => {
    st.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T09:00:00Z") });
    const row = financialLedger.record({
      agentName: "scriptWriter", provider: "gemini", action: "llm_generate",
      modelOrAction: key, unitsUsed: 1_000_000, unitType: "output_tokens",
    });
    assert.strictEqual(row.unitPriceUsd, 7.50 / 1_000_000);
    assert.ok(Math.abs(row.totalCostUsd - 7.50) < 1e-9);
  });
});
