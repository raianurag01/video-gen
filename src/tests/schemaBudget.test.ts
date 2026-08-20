import { test } from "node:test";
import assert from "node:assert";
import {
  estimateTokens,
  estimateToolTokens,
  auditCatalogue,
  compactTool,
  buildCatalogue,
  describeTool,
  type McpTool,
} from "../mcp/schemaBudget";

const verbose: McpTool = {
  name: "video_gen_create_draft",
  description:
    "Create a script draft (three style-framework variants) from research text. Pass styleType up front so the script is written for that style from the start (single-narrator for presenter/whiteboard/typography, two-host dialogue for stock_footage) — omitting it defaults to typography/single-narrator. Returns draftId, topic, and variant ids.",
  inputSchema: {
    type: "object",
    properties: {
      researchText: { type: "string", description: "Research notes / source text to base the script on" },
      styleType: {
        type: "string",
        enum: ["presenter", "whiteboard", "typography", "stock_footage"],
        description: "Video style the script should be written for; shapes narrator mode and tone. Defaults to typography if omitted.",
      },
    },
    required: ["researchText"],
  },
  details: "Long-form notes that must never appear in a listing.",
};

test("token estimation", async (t) => {
  await t.test("scales with content length", () => {
    assert.ok(estimateTokens("a".repeat(400)) === 100);
    assert.strictEqual(estimateTokens(""), 0);
  });

  await t.test("details are excluded from the wire cost", () => {
    const withDetails = estimateToolTokens(verbose);
    const withoutDetails = estimateToolTokens({ ...verbose, details: undefined });
    assert.strictEqual(withDetails, withoutDetails, "details must not be billed in a listing");
  });
});

test("compaction", async (t) => {
  await t.test("keeps a complete first sentence, not a truncated clause", () => {
    const c = compactTool(verbose);
    assert.ok(c.description.endsWith(".") || c.description.endsWith("…"));
    assert.ok(c.description.length < verbose.description.length / 2);
  });

  await t.test("preserves what a caller needs to construct a valid call", () => {
    const c = compactTool(verbose);
    const props = c.inputSchema["properties"] as Record<string, Record<string, unknown>>;
    assert.deepStrictEqual(c.inputSchema["required"], ["researchText"]);
    assert.strictEqual(props["researchText"]["type"], "string");
    // Enums are load-bearing: without them an agent cannot guess valid values.
    assert.deepStrictEqual(props["styleType"]["enum"],
      ["presenter", "whiteboard", "typography", "stock_footage"]);
  });

  await t.test("drops per-property prose, which is the actual bloat", () => {
    const c = compactTool(verbose);
    const props = c.inputSchema["properties"] as Record<string, Record<string, unknown>>;
    assert.strictEqual(props["researchText"]["description"], undefined);
    assert.strictEqual(props["styleType"]["description"], undefined);
  });

  await t.test("never carries details onto the wire", () => {
    assert.strictEqual(compactTool(verbose).details, undefined);
  });

  await t.test("a short description passes through unchanged", () => {
    const small: McpTool = { name: "x", description: "Get status.", inputSchema: { type: "object", properties: {}, required: [] } };
    assert.strictEqual(compactTool(small).description, "Get status.");
  });
});

test("catalogue budgeting", async (t) => {
  await t.test("compaction measurably shrinks the per-turn cost", () => {
    const r = buildCatalogue([verbose, verbose, verbose]);
    assert.ok(r.afterTokens < r.beforeTokens);
    assert.ok(r.savedTokens > 0);
    assert.ok(r.afterTokens < r.beforeTokens * 0.6,
      `expected a big cut, got ${r.beforeTokens} -> ${r.afterTokens}`);
  });

  await t.test("audit flags a catalogue over budget", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...verbose, name: `tool_${i}` }));
    const report = auditCatalogue(many, 1500);
    assert.strictEqual(report.withinBudget, false);
    assert.strictEqual(report.toolCount, 40);
    assert.ok(report.heaviest.length > 0, "should name the worst offenders");
  });

  await t.test("the same tools compacted come back within budget", () => {
    // This is the point of the whole module: 40 editing tools are affordable
    // compacted and not affordable verbose.
    const many = Array.from({ length: 40 }, (_, i) => ({ ...verbose, name: `tool_${i}` }));
    const compacted = buildCatalogue(many).catalogue;
    assert.ok(auditCatalogue(compacted, 4000).withinBudget);
  });

  await t.test("heaviest is sorted worst-first", () => {
    const mixed: McpTool[] = [
      { name: "tiny", description: "x.", inputSchema: { type: "object", properties: {}, required: [] } },
      verbose,
    ];
    assert.strictEqual(auditCatalogue(mixed).heaviest[0].name, verbose.name);
  });
});

test("on-demand disclosure", async (t) => {
  await t.test("returns the full record including details", () => {
    const out = describeTool([verbose], verbose.name);
    assert.match(out, /Long-form notes/);
    assert.match(out, /Research notes \/ source text/);
  });

  await t.test("an unknown name lists what does exist", () => {
    const out = describeTool([verbose], "nope");
    assert.match(out, /Unknown tool/);
    assert.match(out, /video_gen_create_draft/);
  });
});

test("the live MCP catalogue", async (t) => {
  await t.test("stays within its per-turn budget", async () => {
    // A regression guard with teeth: adding the editing surface in the verbose
    // style would silently tax every conversational turn forever. This fails
    // the build instead.
    const { mcpCatalogueAudit } = await import("../mcp/index");
    const a = mcpCatalogueAudit();
    assert.ok(a.withinBudget,
      `MCP catalogue is ${a.totalTokens} tokens, over the ${a.budget} budget. ` +
      `Heaviest: ${a.heaviest.map((h) => `${h.name}(${h.tokens})`).join(", ")}`);
  });

  await t.test("compaction is actually reducing the wire cost", () => {
    return import("../mcp/index").then(({ mcpCatalogueAudit }) => {
      const a = mcpCatalogueAudit();
      assert.ok(a.afterTokens < a.beforeTokens,
        `compaction saved nothing (${a.beforeTokens} -> ${a.afterTokens})`);
    });
  });

  await t.test("exposes a lookup so full docs remain reachable", () => {
    return import("../mcp/index").then(({ mcpCatalogueAudit }) => {
      assert.ok(mcpCatalogueAudit().toolCount >= 9, "describe tool should be on the wire");
    });
  });
});
