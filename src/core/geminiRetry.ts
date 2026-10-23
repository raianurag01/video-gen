import { z } from "zod";
import { getGeminiClient, getModelName } from "./gemini";
import { logger } from "./logger";
import { checkSpend, ESTIMATE, billedOutputTokens } from "./budgetGuard";
import { zodToGemini } from "./zodToGemini";

/**
 * Callers that pass only a Zod schema used to get JSON mode with no schema at
 * all — the researcher's four calls did. Gemini 2.5 Flash guessed the shape
 * well enough; 3.x models invent field names and occasionally emit malformed
 * JSON, so every research run failed validation. Derive the response schema
 * from the Zod schema instead, and fall back to schema-less JSON mode if a
 * schema can't be converted.
 */
function deriveResponseSchema(zodSchema?: z.ZodTypeAny): unknown {
  if (!zodSchema) return undefined;
  try {
    return zodToGemini(zodSchema);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Could not derive Gemini response schema — using plain JSON mode");
    return undefined;
  }
}

export interface GeminiCallConfig {
  model?: string;
  systemInstruction?: string;
  contents: string;
  responseMimeType?: string;
  responseSchema?: unknown;
  maxRetries?: number;
  timeoutMs?: number;
  draftId?: string;
  agentName?: 'researcher' | 'scriptWriter' | 'styleDirector' | 'videoRenderer' | 'voice' | 'memory' | 'publisher' | 'system';
  action?: string;
}

/**
 * Calls Gemini with retry (transient errors + Zod parse failures),
 * timeout protection, and token usage logging.
 *
 * Returns the raw parsed JSON (caller validates with Zod separately
 * or passes a zodSchema for auto-validation + retry on parse failure).
 */
export async function callGemini<T>(
  config: GeminiCallConfig,
  zodSchema?: z.ZodType<T>
): Promise<T> {
  const maxRetries = config.maxRetries ?? 2;
  const timeoutMs = config.timeoutMs ?? 30_000;
  const modelName = config.model ?? getModelName();
  const responseSchema = config.responseSchema ?? deriveResponseSchema(zodSchema);

  // Retries re-bill, so the estimate covers every attempt.
  const promptChars = config.contents.length + (config.systemInstruction?.length ?? 0);
  checkSpend(`gemini.${config.action ?? "llm_generate"}`, config.draftId, ESTIMATE.llm(promptChars) * (maxRetries + 1));

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let response;
      try {
        response = await getGeminiClient().models.generateContent({
          model: modelName,
          contents: config.contents,
          config: {
            systemInstruction: config.systemInstruction,
            responseMimeType: config.responseMimeType ?? "application/json",
            responseSchema: responseSchema as any,
            abortSignal: controller.signal,
          },
        });
      } finally {
        clearTimeout(timer);
      }

      // Log token usage & record to financial ledger
      const usage = (response as any).usageMetadata;
      if (usage) {
        logger.info({
          model: modelName,
          promptTokens: usage.promptTokenCount,
          candidateTokens: usage.candidatesTokenCount,
          thoughtsTokens: usage.thoughtsTokenCount,
          totalTokens: usage.totalTokenCount,
        }, "Gemini token usage");

        {
          const { financialLedger } = require("./financialLedger");
          if (usage.promptTokenCount > 0) {
            financialLedger.record({
              draftId: config.draftId,
              agentName: config.agentName || 'system',
              provider: 'gemini',
              action: config.action || 'llm_generate',
              modelOrAction: `${modelName}:input`,
              unitsUsed: usage.promptTokenCount,
              unitType: 'input_tokens',
              isRepair: attempt > 0,
            });
          }
          const outputTokens = billedOutputTokens(usage);
          if (outputTokens > 0) {
            financialLedger.record({
              draftId: config.draftId,
              agentName: config.agentName || 'system',
              provider: 'gemini',
              action: config.action || 'llm_generate',
              modelOrAction: `${modelName}:output`,
              unitsUsed: outputTokens,
              unitType: 'output_tokens',
              isRepair: attempt > 0,
            });
          }
        }
      }

      const raw = response.text ?? "";
      if (!raw.trim()) {
        throw new Error("Gemini returned empty response");
      }

      // Parse JSON: try direct parse first, then regex fallback
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Regex fallback: find first JSON object
        const m = raw.match(/\{[\s\S]*?\}(?=[^}]*$)/) || raw.match(/\{[\s\S]*\}/);
        if (!m) throw new Error("No JSON object found in model response");
        parsed = JSON.parse(m[0]);
      }

      // Validate with Zod if provided
      if (zodSchema) {
        const result = zodSchema.safeParse(parsed);
        if (!result.success) {
          const errMsg = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
          // On Zod failure, retry with the error message appended
          if (attempt < maxRetries) {
            logger.warn({ attempt, errors: errMsg }, "Gemini output failed Zod validation — retrying");
            config.contents += `\n\n[SYSTEM: Your previous response had validation errors: ${errMsg}. Please fix and respond again with valid JSON.]`;
            continue;
          }
          throw new Error(`Zod validation failed after ${maxRetries + 1} attempts: ${errMsg}`);
        }
        return result.data;
      }

      return parsed as T;
    } catch (err) {
      lastError = err as Error;
      // An unrecorded call must not be retried (that would re-bill, unmetered).
      if (lastError.name === "LedgerWriteError") throw lastError;
      const msg = lastError.message ?? "";

      // Abort timeout
      if (msg.includes("aborted") || msg.includes("AbortError")) {
        if (attempt < maxRetries) {
          logger.warn({ attempt, timeoutMs }, "Gemini call timed out — retrying");
          continue;
        }
        throw new Error(`Gemini call timed out after ${maxRetries + 1} attempts (${timeoutMs}ms each)`);
      }

      // Transient HTTP errors (429, 5xx)
      const is429or5xx = msg.includes("429") || msg.includes("500") || msg.includes("503") || msg.includes("RESOURCE_EXHAUSTED");
      if (is429or5xx && attempt < maxRetries) {
        const delay = Math.pow(2, attempt) * 1000;
        logger.warn({ attempt, delay, error: msg.slice(0, 100) }, "Gemini transient error — backing off");
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      // Non-retryable
      throw lastError;
    }
  }

  throw lastError ?? new Error("Gemini call failed after all retries");
}
