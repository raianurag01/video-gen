import { logger } from "../../core/logger";
import { checkSpend, recordChatUsage, ESTIMATE } from "../../core/budgetGuard";
import {
  buildResearchPrompt,
  buildSynthesisPrompt,
  RESEARCH_SYSTEM_PROMPT,
  SYNTHESIS_SYSTEM_PROMPT,
} from "./prompts";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ManualResearch {
  /** Human-readable source name, e.g. "Claude", "ChatGPT" */
  source: string;
  /** The pasted research text */
  text: string;
}

export interface TopicResearcherInput {
  topic: string;
  /** Optional research pasted manually from Claude / ChatGPT */
  manualResearch?: ManualResearch[];
}

export interface TopicResearcherResult {
  /** The final synthesized master research document */
  masterDoc: string;
  /** The raw xAI research before synthesis */
  xaiRaw: string;
}

// ── xAI API helper ────────────────────────────────────────────────────────────

const XAI_BASE = process.env.XAI_API_BASE ?? "https://api.x.ai/v1";

function xaiKey(): string {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new Error("XAI_API_KEY is not set");
  return key;
}

interface XaiChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface XaiChatOptions {
  model?: string;
  messages: XaiChatMessage[];
  temperature?: number;
}

const DEFAULT_XAI_MODEL = process.env.XAI_CHAT_MODEL ?? "grok-4.20-non-reasoning";

async function xaiChat(opts: XaiChatOptions): Promise<string> {
  const model = opts.model ?? DEFAULT_XAI_MODEL;
  checkSpend("xai.research", undefined, ESTIMATE.llm(opts.messages.reduce((n, m) => n + m.content.length, 0)));
  const body: Record<string, unknown> = {
    model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.7,
  };

  const res = await fetch(`${XAI_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${xaiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`xAI chat failed (${res.status}): ${errText.slice(0, 400)}`);
  }

  const data = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  recordChatUsage("xai", model, data.usage, "researcher", "topic_research");

  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("xAI returned empty content");
  return content;
}

// ── Agent ─────────────────────────────────────────────────────────────────────

export class TopicResearcherAgent {
  /**
   * Step 1: Deep-research the topic via xAI Grok (with web search).
   * Step 2: Synthesize xAI output + any manually pasted sources into one master doc.
   */
  async run(input: TopicResearcherInput): Promise<TopicResearcherResult> {
    const { topic, manualResearch = [] } = input;

    logger.info({ topic, manualSources: manualResearch.length }, "TopicResearcher: starting research");

    // ── Step 1: xAI deep research ──────────────────────────────────────────
    const xaiRaw = await xaiChat({
      model: DEFAULT_XAI_MODEL,
      messages: [
        { role: "system", content: RESEARCH_SYSTEM_PROMPT },
        { role: "user", content: buildResearchPrompt(topic) },
      ],
    });

    logger.info({ topic, xaiLength: xaiRaw.length }, "TopicResearcher: xAI research complete");

    // ── Step 2: Synthesis ─────────────────────────────────────────────────────
    // Skip a second API call if there are no manual sources — the xAI research
    // is already a coherent document, so synthesis would just paraphrase it.
    let masterDoc: string;

    if (manualResearch.length === 0) {
      logger.info({ topic }, "TopicResearcher: no manual sources — using xAI research as master doc");
      masterDoc = xaiRaw;
    } else {
      logger.info({ topic, manualSources: manualResearch.length }, "TopicResearcher: synthesizing sources");
      masterDoc = await xaiChat({
        model: DEFAULT_XAI_MODEL,
        messages: [
          { role: "system", content: SYNTHESIS_SYSTEM_PROMPT },
          {
            role: "user",
            content: buildSynthesisPrompt(topic, xaiRaw, manualResearch),
          },
        ],
        temperature: 0.5,
      });
      logger.info({ topic, masterLength: masterDoc.length }, "TopicResearcher: synthesis complete");
    }

    return { masterDoc, xaiRaw };
  }
}
