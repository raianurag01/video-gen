// ─────────────────────────────────────────────────────────────────────────────
// MCP schema budgeting and progressive disclosure.
//
// Every tool an MCP server exposes costs tokens on EVERY conversational turn,
// before the agent does any work. The published example is the GitHub MCP
// server injecting ~17,600 tokens purely to describe itself — a one-word query
// against it costs 17,601 tokens.
//
// This server is at ~900 tokens for 8 tools, which is fine. The danger is what
// happens next: the editing surface (timeline ops, media ingest, effects,
// moments) is another 20+ tools. Written in the same verbose style that is
// 3,000+ tokens of permanent overhead on every turn forever.
//
// The fix is progressive disclosure. Keep the always-loaded catalogue thin —
// enough for an agent to know a tool EXISTS and roughly what it does — and move
// the full schema behind an explicit lookup the agent calls only when it has
// decided to use that tool.
// ─────────────────────────────────────────────────────────────────────────────

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Long-form docs, examples, caveats. NEVER sent in the catalogue. */
  details?: string;
}

/**
 * Rough token count. Deliberately not a real tokenizer: this is for budgeting
 * and for failing a build when the surface bloats, and ~4 chars per token is
 * close enough for both. Using a real tokenizer here would add a dependency to
 * serve a number that only needs to be the right order of magnitude.
 */
export function estimateTokens(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return Math.ceil(text.length / 4);
}

export function estimateToolTokens(tool: McpTool): number {
  // details is excluded on purpose — it never goes on the wire in a listing.
  const { details: _d, ...wire } = tool;
  return estimateTokens(wire);
}

export function estimateCatalogueTokens(tools: McpTool[]): number {
  return tools.reduce((sum, t) => sum + estimateToolTokens(t), 0);
}

export interface BudgetReport {
  toolCount: number;
  totalTokens: number;
  budget: number;
  withinBudget: boolean;
  /** Worst offenders first — where to spend trimming effort. */
  heaviest: Array<{ name: string; tokens: number }>;
}

/**
 * Checks the catalogue against a budget. Wire this into a test so a future tool
 * addition that doubles the per-turn overhead fails loudly instead of quietly
 * taxing every request.
 */
export function auditCatalogue(tools: McpTool[], budget = 1500): BudgetReport {
  const heaviest = tools
    .map((t) => ({ name: t.name, tokens: estimateToolTokens(t) }))
    .sort((a, b) => b.tokens - a.tokens);
  const totalTokens = heaviest.reduce((s, x) => s + x.tokens, 0);
  return {
    toolCount: tools.length,
    totalTokens,
    budget,
    withinBudget: totalTokens <= budget,
    heaviest: heaviest.slice(0, 5),
  };
}

/**
 * Strips a tool down to what an agent needs in order to CHOOSE it: the name, a
 * one-line summary, and the required parameter names. Everything else — full
 * descriptions per property, enums, examples, caveats — is available on demand.
 *
 * The first sentence is kept rather than a truncation, so the summary always
 * reads as a complete thought instead of trailing off mid-clause.
 */
export function compactTool(tool: McpTool, summaryMaxChars = 110): McpTool {
  const firstSentence = tool.description.split(/(?<=[.!?])\s/)[0] ?? tool.description;
  const summary =
    firstSentence.length <= summaryMaxChars
      ? firstSentence
      : `${firstSentence.slice(0, summaryMaxChars - 1).trimEnd()}…`;

  const props = (tool.inputSchema?.["properties"] ?? {}) as Record<string, Record<string, unknown>>;
  const required = (tool.inputSchema?.["required"] ?? []) as string[];

  // Keep the type and enum (an agent cannot construct a valid call without
  // knowing the allowed values) but drop prose descriptions.
  const leanProps: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(props)) {
    const lean: Record<string, unknown> = { type: spec["type"] ?? "string" };
    if (spec["enum"]) lean["enum"] = spec["enum"];
    if (spec["items"]) lean["items"] = spec["items"];
    leanProps[key] = lean;
  }

  return {
    name: tool.name,
    description: summary,
    inputSchema: { type: "object", properties: leanProps, required },
  };
}

export interface DisclosureResult {
  catalogue: McpTool[];
  savedTokens: number;
  beforeTokens: number;
  afterTokens: number;
}

/** Applies compaction across a whole catalogue and reports what it bought. */
export function buildCatalogue(tools: McpTool[]): DisclosureResult {
  const beforeTokens = estimateCatalogueTokens(tools);
  const catalogue = tools.map((t) => compactTool(t));
  const afterTokens = estimateCatalogueTokens(catalogue);
  return {
    catalogue,
    beforeTokens,
    afterTokens,
    savedTokens: Math.max(0, beforeTokens - afterTokens),
  };
}

/**
 * The full record for one tool, for the on-demand lookup. This is what an agent
 * receives when it asks about a tool it intends to call — paid once, at the
 * moment it is useful, instead of on every turn forever.
 */
export function describeTool(tools: McpTool[], name: string): string {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    return `Unknown tool '${name}'. Available: ${tools.map((t) => t.name).join(", ")}`;
  }
  return JSON.stringify(
    {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.details ? { details: tool.details } : {}),
    },
    null,
    2
  );
}
