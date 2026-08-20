import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractJson, extractJsonArray } from "../core/extractJson";
import { mapWithConcurrency } from "../core/concurrency";
import { PublisherAgent } from "../agents/publisher";
import { AssetMatcherAgent, Scene } from "../agents/assetMatcher";

describe("Agent Hardening Tests", () => {
  describe("extractJson Utility", () => {
    it("parses valid direct JSON without throwing", () => {
      const input = '{"hello":"world"}';
      const result = extractJson<{ hello: string }>(input);
      assert.strictEqual(result.hello, "world");
    });

    it("extracts and parses JSON with trailing prose (non-greedy regex fallback)", () => {
      const input = 'Here is the result:\n{\n  "status": "success",\n  "data": [1, 2, 3]\n}\nHope this helps!';
      const result = extractJson<{ status: string; data: number[] }>(input);
      assert.strictEqual(result.status, "success");
      assert.deepEqual(result.data, [1, 2, 3]);
    });

    it("parses valid direct JSON arrays", () => {
      const input = '[{"id":1},{"id":2}]';
      const result = extractJsonArray<Array<{ id: number }>>(input);
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].id, 1);
    });

    it("extracts and parses JSON arrays with leading/trailing text", () => {
      const input = 'Behold:\n[\n  {"val": "a"},\n  {"val": "b"}\n]\nThat is all.';
      const result = extractJsonArray<Array<{ val: string }>>(input);
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].val, "a");
    });
  });

  describe("mapWithConcurrency Utility", () => {
    it("runs task on all items and respects limit", async () => {
      const items = [1, 2, 3, 4, 5];
      let active = 0;
      let maxActive = 0;

      const results = await mapWithConcurrency(items, 2, async (item) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return item * 2;
      });

      assert.deepEqual(results, [2, 4, 6, 8, 10]);
      assert.ok(maxActive <= 2, `maxActive was ${maxActive}, expected <= 2`);
    });

    it("fails fast on first error in failFast=true mode", async () => {
      const items = [1, 2, 3];
      let processed = 0;

      await assert.rejects(
        mapWithConcurrency(items, 1, async (item) => {
          processed++;
          if (item === 2) throw new Error("Item 2 failed");
          return item;
        }, true),
        /Item 2 failed/
      );

      // In fail-fast mode, once item 2 throws, the worker loop stops and item 3 is never run.
      assert.strictEqual(processed, 2);
    });

    it("collects all errors and throws AggregateError in failFast=false mode", async () => {
      const items = [1, 2, 3];
      let processed = 0;

      await assert.rejects(
        mapWithConcurrency(items, 1, async (item) => {
          processed++;
          if (item === 2 || item === 3) throw new Error(`Failed ${item}`);
          return item;
        }, false),
        (err: any) => {
          assert.ok(err instanceof AggregateError);
          assert.strictEqual(err.errors.length, 2);
          assert.strictEqual(err.errors[0].message, "Failed 2");
          assert.strictEqual(err.errors[1].message, "Failed 3");
          return true;
        }
      );

      // In collect-all mode, all items must be processed.
      assert.strictEqual(processed, 3);
    });
  });

  describe("PublisherAgent Fallback", () => {
    it("returns correct fallback metadata structure for YouTube", () => {
      const publisher = new PublisherAgent();
      const meta = (publisher as any).generateFallback("React Hooks Explained", "youtube", "Some research info");

      assert.strictEqual(meta.title, "React Hooks Explained — Full Breakdown (2026)");
      assert.ok(meta.description.includes("React Hooks Explained"));
      assert.ok(meta.description.includes("Some research info"));
      assert.ok(meta.tags.includes("react"));
      assert.ok(meta.tags.includes("hooks"));
    });

    it("returns correct fallback metadata structure for Instagram", () => {
      const publisher = new PublisherAgent();
      const meta = (publisher as any).generateFallback("React Hooks Explained", "instagram");

      assert.strictEqual(meta.title, "✨ React Hooks Explained");
      assert.ok(meta.description.includes("#react"));
      assert.ok(meta.description.includes("#hooks"));
      assert.ok(meta.tags.includes("react"));
    });
  });

  describe("AssetMatcherAgent Async Matching", () => {
    it("successfully runs async local match and generates placeholders", async () => {
      const matcher = new AssetMatcherAgent();
      const scenes: Scene[] = [
        {
          sceneId: 1,
          text: "Let us discuss some tech ideas.",
          visualCue: "Show a laptop with code",
          durationEstimate: 2.5,
          actionMarker: "none"
        }
      ];

      const matched = await matcher.matchSceneAssets(scenes);
      assert.strictEqual(matched.length, 1);
      assert.ok(matched[0].brollAssetPath && matched[0].brollAssetPath.includes("placeholder_tech_2.5s.mp4"));
    });
  });
});
