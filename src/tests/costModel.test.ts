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

  await t.test("Grok text is far dearer than Gemini Flash", () => {
    // The point of pinning this: it stops anyone "consolidating on Grok"
    // without noticing the agents get ~16x more expensive.
    const gemini = unitPriceInr("gemini", "gemini-2.5-flash:input", 1_000_000);
    const grok = unitPriceInr("xai", "grok-4.3:input", 1_000_000);
    assert.ok(grok > gemini * 10, `Grok ${grok} vs Gemini ${gemini}`);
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
