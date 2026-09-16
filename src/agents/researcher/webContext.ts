import { getGeminiClient, getModelName } from "../../core/gemini";
import { logger } from "../../core/logger";
import { checkSpend, ESTIMATE } from "../../core/budgetGuard";
import { WebContext } from "./schemas";

/**
 * Optional, opt-in live web-search context for a research topic. Runs alongside (never inside)
 * the verified plan→act→verify→repair lifecycle — a failure or timeout here degrades to `null`
 * and never blocks or delays the real ResearchPack.
 *
 * Bypasses callGemini deliberately: there's no Zod schema to validate against (see WebContext's
 * comment in schemas.ts for why), so the retry-on-validation-failure behavior callGemini exists
 * for doesn't apply here. Financial tracking is still recorded directly, same pattern imageGen.ts
 * uses for its own non-callGemini Gemini call.
 */
export async function fetchWebContext(topic: string, draftId?: string): Promise<WebContext | null> {
  if (!topic || !topic.trim()) return null;

  try {
    // Search grounding is billed on top of tokens; the flat allowance covers it.
    checkSpend("gemini.webContext", draftId, ESTIMATE.llm(topic.length + 400) + 0.035);
    const res = await getGeminiClient().models.generateContent({
      model: getModelName(),
      contents: `Topic: "${topic.trim()}"\n\nIn 3-5 sentences, note anything currently notable, recently changed, or newly relevant about this topic — current stats, recent developments, present-day framing. If nothing meaningfully current applies, say so briefly rather than padding with generic background.`,
      config: { tools: [{ googleSearch: {} }] },
    });

    const summary = (res.text ?? "").trim();
    if (!summary) return null;

    const chunks = res.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const citations = chunks
      .map((c) => c.web?.uri)
      .filter((uri): uri is string => Boolean(uri));

    try {
      const { financialLedger } = require("../../core/financialLedger");
      const usage = (res as any).usageMetadata;
      if (usage?.promptTokenCount > 0) {
        financialLedger.record({
          draftId,
          agentName: "researcher",
          provider: "gemini",
          action: "web_context_refresh",
          modelOrAction: `${getModelName()}:input`,
          unitsUsed: usage.promptTokenCount,
          unitType: "input_tokens",
        });
      }
      if (usage?.candidatesTokenCount > 0) {
        financialLedger.record({
          draftId,
          agentName: "researcher",
          provider: "gemini",
          action: "web_context_refresh",
          modelOrAction: `${getModelName()}:output`,
          unitsUsed: usage.candidatesTokenCount,
          unitType: "output_tokens",
        });
      }
    } catch {
      // Non-blocking financial logging error safeguard
    }

    return { asOf: new Date().toISOString(), summary, citations: [...new Set(citations)] };
  } catch (err) {
    logger.warn({ error: (err as Error).message }, "fetchWebContext failed — continuing without live web context");
    return null;
  }
}
