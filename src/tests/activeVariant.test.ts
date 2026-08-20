import { test } from "node:test";
import assert from "node:assert";
import { resolveActiveVariantKey, getActiveVariant, type ScriptDraft } from "../pipeline/db";
import type { Script } from "../agents/scriptWriter";

const script = (variantId: string): Script => ({
  variantId,
  framework: "Kallaway",
  scenes: [],
  meta: { wordCount: 0, targetWpm: 150, speechSeconds: 0, pauseSeconds: 0, totalSeconds: 0 },
});

const draft = (activeVariantId: string | null, keys: string[]): ScriptDraft =>
  ({
    activeVariantId,
    variants: Object.fromEntries(keys.map((k) => [k, script(k)])),
  } as unknown as ScriptDraft);

test("active variant resolution", async (t) => {
  await t.test("honours the user's selection over insertion order", () => {
    const d = draft("variant_2_action", ["variant_1_suspense", "variant_2_action"]);
    assert.strictEqual(resolveActiveVariantKey(d), "variant_2_action");
    assert.strictEqual(getActiveVariant(d)?.variantId, "variant_2_action");
  });

  await t.test("falls back to insertion order when unset", () => {
    const d = draft(null, ["variant_1_suspense", "variant_2_action"]);
    assert.strictEqual(resolveActiveVariantKey(d), "variant_1_suspense");
  });

  await t.test("falls back when the selection points at a missing variant", () => {
    const d = draft("variant_9_gone", ["variant_1_suspense"]);
    assert.strictEqual(resolveActiveVariantKey(d), "variant_1_suspense");
  });

  await t.test("returns undefined for a draft with no variants", () => {
    const d = draft(null, []);
    assert.strictEqual(resolveActiveVariantKey(d), undefined);
    assert.strictEqual(getActiveVariant(d), undefined);
  });
});
