import { logger } from "../../core/logger";
import { checkSpend, recordChatUsage, ESTIMATE } from "../../core/budgetGuard";
import { buildScriptPrompt, SCRIPT_SYSTEM_PROMPT, type DualScript, type ScriptScene } from "./prompts";

// ── xAI API helper (minimal, avoids importing the full xai.ts service) ────────

const XAI_BASE = process.env.XAI_API_BASE ?? "https://api.x.ai/v1";

function xaiKey(): string {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new Error("XAI_API_KEY is not set");
  return key;
}

const DEFAULT_XAI_MODEL = process.env.XAI_CHAT_MODEL ?? "grok-4.20-non-reasoning";

type ChatUsage = { prompt_tokens?: number; completion_tokens?: number };

/** Gate before the request, record what the response says it used. */
function gateScriptCall(systemPrompt: string, userPrompt: string): void {
  checkSpend("xai.script", undefined, ESTIMATE.llm(systemPrompt.length + userPrompt.length));
}
function recordScriptCall(usage: ChatUsage | undefined): void {
  recordChatUsage("xai", DEFAULT_XAI_MODEL, usage, "scriptWriter", "topic_script");
}

async function xaiChatJson<T>(systemPrompt: string, userPrompt: string): Promise<T> {
  gateScriptCall(systemPrompt, userPrompt);
  const res = await fetch(`${XAI_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${xaiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: DEFAULT_XAI_MODEL,
      temperature: 0.8,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`xAI chat failed (${res.status}): ${errText.slice(0, 400)}`);
  }

  const data = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
    usage?: ChatUsage;
  };
  recordScriptCall(data.usage);

  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("xAI returned empty content");

  try {
    return JSON.parse(content) as T;
  } catch {
    throw new Error(`xAI returned invalid JSON: ${content.slice(0, 200)}`);
  }
}

// ── Validation ────────────────────────────────────────────────────────────────

function validateAndFixScript(raw: unknown, topic: string): DualScript {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Script output is not an object");
  }

  const obj = raw as Record<string, unknown>;

  if (!Array.isArray(obj.scenes)) {
    throw new Error("Script missing 'scenes' array");
  }

  const scenes = obj.scenes as Array<Record<string, unknown>>;

  if (scenes.length === 0) {
    throw new Error("Script has zero scenes");
  }

  // Enforce exactly 6 scenes — trim if over, duplicate last if under
  let normalizedScenes: ScriptScene[] = scenes.slice(0, 6).map((s, i) => ({
    sceneId: i + 1,
    narration: String(s.narration ?? ""),
    durationSeconds: 10,
    videoPrompt: String(s.videoPrompt ?? s.video_prompt ?? ""),
    style: String(s.style ?? "cinematic"),
  }));

  while (normalizedScenes.length < 6) {
    const last = normalizedScenes[normalizedScenes.length - 1];
    normalizedScenes.push({ ...last, sceneId: normalizedScenes.length + 1 });
  }

  return {
    topic,
    totalDurationSeconds: 60,
    scenes: normalizedScenes,
  };
}

// ── Agent ─────────────────────────────────────────────────────────────────────

export type { DualScript, ScriptScene };

export class VideoScriptWriterAgent {
  /**
   * Generates a dual Audio + Video Prompt script (6 scenes × 10s) from a
   * master research document.
   *
   * Uses xAI Grok with JSON mode to guarantee structured output.
   * Validates and normalises the response to always return exactly 6 scenes.
   */
  async run(topic: string, masterDoc: string): Promise<DualScript> {
    logger.info({ topic }, "VideoScriptWriter: generating dual script");

    const userPrompt = buildScriptPrompt(topic, masterDoc);

    let raw: unknown;
    try {
      raw = await xaiChatJson<unknown>(SCRIPT_SYSTEM_PROMPT, userPrompt);
    } catch (err) {
      // Retry once without JSON mode as a fallback (some edge cases)
      logger.warn({ topic, err }, "VideoScriptWriter: JSON mode failed, retrying without");
      gateScriptCall(SCRIPT_SYSTEM_PROMPT, userPrompt);
      const res = await fetch(`${XAI_BASE}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${xaiKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: DEFAULT_XAI_MODEL,
          temperature: 0.7,
          messages: [
            { role: "system", content: SCRIPT_SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!res.ok) throw new Error(`xAI retry failed (${res.status})`);
      const data = (await res.json()) as { choices: Array<{ message: { content: string } }>; usage?: ChatUsage };
      recordScriptCall(data.usage);
      const text = data.choices?.[0]?.message?.content ?? "";
      // Extract JSON from the response (model may wrap in markdown)
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) throw new Error("Could not extract JSON from retry response");
      raw = JSON.parse(match[0]);
    }

    const script = validateAndFixScript(raw, topic);

    logger.info(
      { topic, scenes: script.scenes.length, totalSeconds: script.totalDurationSeconds },
      "VideoScriptWriter: script generated"
    );

    return script;
  }
}
