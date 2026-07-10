import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { z } from "zod";
import type { ScriptDraft } from "../pipeline/db";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const FLASH_MODEL = "gemini-2.5-flash";

const VisualBeatSchema = z.object({
  timestamp: z.number(),
  action: z.string(),
  asset: z.string(),
  transition: z.enum(["cut", "smash_cut", "wipe", "dissolve", "ping"]),
});

const AudioBeatSchema = z.object({
  timestamp: z.number(),
  text: z.string(),
  emphasis: z.array(z.string()),
  pauseAfter: z.number(),
});

const SceneRowSchema = z.object({
  sceneId: z.number(),
  visual: VisualBeatSchema,
  audio: AudioBeatSchema,
  speakerId: z.enum(["host_A", "host_B"]),
  voicePreset: z.string(),
});

const ScriptMetaSchema = z.object({
  wordCount: z.number(),
  targetWpm: z.number(),
  speechSeconds: z.number(),
  pauseSeconds: z.number(),
  totalSeconds: z.number(),
});

export const ScriptSchema = z.object({
  variantId: z.string(),
  framework: z.string(),
  scenes: z.array(SceneRowSchema),
  meta: ScriptMetaSchema,
});

export type VisualBeat = z.infer<typeof VisualBeatSchema>;
export type AudioBeat = z.infer<typeof AudioBeatSchema>;
export type SceneRow = z.infer<typeof SceneRowSchema>;
export type ScriptMeta = z.infer<typeof ScriptMetaSchema>;
export type Script = z.infer<typeof ScriptSchema>;

// Gemini structured-output mirrors of the Zod shapes above, used as responseSchema.
const VISUAL_BEAT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    timestamp: { type: Type.NUMBER },
    action: { type: Type.STRING },
    asset: { type: Type.STRING },
    transition: {
      type: Type.STRING,
      enum: ["cut", "smash_cut", "wipe", "dissolve", "ping"],
    },
  },
  required: ["timestamp", "action", "asset", "transition"],
};

const AUDIO_BEAT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    timestamp: { type: Type.NUMBER },
    text: { type: Type.STRING },
    emphasis: { type: Type.ARRAY, items: { type: Type.STRING } },
    pauseAfter: { type: Type.NUMBER },
  },
  required: ["timestamp", "text", "emphasis", "pauseAfter"],
};

const SCENE_ROW_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    sceneId: { type: Type.NUMBER },
    visual: VISUAL_BEAT_SCHEMA,
    audio: AUDIO_BEAT_SCHEMA,
    speakerId: { type: Type.STRING, enum: ["host_A", "host_B"] },
    voicePreset: { type: Type.STRING },
  },
  required: ["sceneId", "visual", "audio", "speakerId", "voicePreset"],
};

const SCRIPT_META_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    wordCount: { type: Type.NUMBER },
    targetWpm: { type: Type.NUMBER },
    speechSeconds: { type: Type.NUMBER },
    pauseSeconds: { type: Type.NUMBER },
    totalSeconds: { type: Type.NUMBER },
  },
  required: ["wordCount", "targetWpm", "speechSeconds", "pauseSeconds", "totalSeconds"],
};

const SCRIPT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    variantId: { type: Type.STRING },
    framework: { type: Type.STRING },
    scenes: { type: Type.ARRAY, items: SCENE_ROW_SCHEMA },
    meta: SCRIPT_META_SCHEMA,
  },
  required: ["variantId", "framework", "scenes", "meta"],
};

const SCRIPT_WITH_TOPIC_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    topic: { type: Type.STRING },
    ...SCRIPT_SCHEMA.properties,
  },
  required: ["topic", ...(SCRIPT_SCHEMA.required ?? [])],
};

const TIMELINE_PATCH_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    targetSceneId: { type: Type.STRING },
    updatedScript: SCRIPT_SCHEMA,
  },
  required: ["targetSceneId", "updatedScript"],
};

export function computeMeta(scenes: SceneRow[], wpm: number): ScriptMeta {
  const allText = scenes.map((s) => s.audio.text).join(" ");
  const wordCount = allText.split(/\s+/).filter(Boolean).length;
  const speechSeconds = (wordCount / wpm) * 60;
  const pauseSeconds = scenes.reduce((sum, s) => sum + s.audio.pauseAfter, 0);
  return {
    wordCount,
    targetWpm: wpm,
    speechSeconds: Math.round(speechSeconds * 10) / 10,
    pauseSeconds: Math.round(pauseSeconds * 10) / 10,
    totalSeconds: Math.round((speechSeconds + pauseSeconds) * 10) / 10,
  };
}

function extractJson<T>(raw: string, arrayWrapper = false): T {
  const pattern = arrayWrapper ? /\[[\s\S]*\]/ : /\{[\s\S]*\}/;
  const m = raw.match(pattern);
  if (!m) throw new Error("No JSON found in model response");
  return JSON.parse(m[0]) as T;
}

const VARIANT_PROMPTS: Record<
  string,
  { framework: string; wpm: number; instructions: string }
> = {
  variant_1_suspense: {
    framework: "Parveen Kumar",
    wpm: 140,
    instructions: `Framework: Parveen Kumar — Curiosity-Gap / Suspense.
Rules:
- Open with a DEEP CURIOSITY GAP: pose an unresolved question or striking contradiction. Never state the answer in the first scene.
- Conversational wording only — write exactly as you would say it aloud to a friend.
- Pattern-interrupt visual scene changes or sharp camera PING transitions every 12-15 seconds to fight sensory adaptation.
- Each visual.action must be written in active present tense with concrete nouns (e.g., "Graph bars spike upward past the 400% mark" not "show growth").
- audio.pauseAfter for sentence-ending scenes must be 0.5 seconds; mid-sentence pauses 0 seconds.
- Target 140 WPM narration pace.`,
  },
  variant_2_action: {
    framework: "Kallaway",
    wpm: 160,
    instructions: `Framework: Kallaway — Click Confirmation / Action-First.
Rules:
- STRICT Click Confirmation rule: within the first 3 seconds of visual track, explicitly show the exact thumbnail graphic that the viewer clicked on (e.g., "Thumbnail graphic: bold red text '$10K in 30 Days' fades in over face-cam frame").
- Fast-paced, punchy sentence construction — no filler words, no hedging.
- Each visual.action must be written in active present tense with concrete nouns.
- audio.pauseAfter for sentence-ending scenes must be 0.5 seconds; mid-sentence 0 seconds.
- Target 160 WPM narration pace — deliver information rapidly.`,
  },
  variant_3_interactive: {
    framework: "AniThing",
    wpm: 130,
    instructions: `Framework: AniThing — Avatar-Interactive / Theatrical.
Rules:
- The digital avatar MUST physically interact with presentation elements every scene: pointing directly at data visualizations, wiping text overlays off the screen with an arm swipe, underlining words with a finger.
- visual.action must specify the avatar body gesture and the UI element being touched/manipulated using concrete nouns (e.g., "Avatar right hand sweeps the bar chart label off the frame to the left").
- Theatrical pacing — let dramatic statements land before continuing.
- audio.pauseAfter for sentence-ending scenes must be 0.5 seconds; mid-sentence 0 seconds.
- Target 130 WPM narration pace.`,
  },
};

function buildSystemPrompt(
  variantId: string,
  cfg: { framework: string; wpm: number; instructions: string }
): string {
  const hostAName = process.env.HOST_A_NAME || "Kamal";
  const hostBName = process.env.HOST_B_NAME || "Anurag";

  return `You are a professional video script architect. Enforce the following framework rules without exception.

${cfg.instructions}

Dual-narrator conversational format (applies on top of the framework rules above):
- Format the entire script as an engaging, podcast-style conversation between two distinct co-hosts, not two monologues. Every scene's audio.text is spoken by exactly one host, tagged via "speakerId": "host_A" | "host_B".

- host_A = ${hostAName} (The Guide): the process facilitator. Embody the Explorer and Ruler archetypes. Use Socratic questioning, conversational lubricants (hedges like "perhaps", rising intonation), and negative politeness strategies to steer the timeline without being overly authoritarian.
- host_B = ${hostBName} (The Scholar): the content authority. Embody the Sage archetype. Focus heavily on deep data synthesis, precise literal descriptions, and systems thinking (e.g. breaking down complex philosophical frameworks).

- ${hostBName} presents objective facts cleanly, without hedging.
- ${hostAName} must validate ${hostBName}'s positive face using agreement strategies (e.g. "That is exactly the point that emerges when...") before dynamically shifting focus to the next beat.
- Prevent cognitive loops: if ${hostBName}'s scene reads as over-lecturing (dense, unbroken exposition), the following ${hostAName} scene MUST intervene with Socratic clarification — a short pointed question that redirects rather than a passive acknowledgement.

- STRICT ALTERNATION: speakerId MUST flip between "host_A" and "host_B" on every single consecutive scene — no two consecutive scenes may share the same speakerId. Simulate natural back-and-forth banter (question/answer, reaction/elaboration), never a monologue block.
- Set "voicePreset" to "guide_energetic" for every host_A scene and "scholar_analytical" for every host_B scene.
- visual.action MUST open with a physical action cue matching the CURRENT scene's active speaker (e.g. "${hostAName} gestures warmly, leaning in" / "${hostBName} smiles while explaining, hand raised") before the concrete on-screen visual content.

Output requirements:
- Respond with ONLY a single raw JSON object. No markdown code fences, no prose, no explanation before or after the JSON.
- The JSON MUST validate against exactly this structure:
{
  "topic": string,
  "variantId": "${variantId}",
  "framework": "${cfg.framework}",
  "scenes": [
    {
      "sceneId": number,
      "visual": {
        "timestamp": number,
        "action": string,
        "asset": string,
        "transition": "cut"|"smash_cut"|"wipe"|"dissolve"|"ping"
      },
      "audio": {
        "timestamp": number,
        "text": string,
        "emphasis": string[],
        "pauseAfter": number
      },
      "speakerId": "host_A"|"host_B",
      "voicePreset": "guide_energetic"|"scholar_analytical"
    }
  ],
  "meta": {
    "wordCount": number,
    "targetWpm": ${cfg.wpm},
    "speechSeconds": number,
    "pauseSeconds": number,
    "totalSeconds": number
  }
}
- All visual.action values: active present tense, concrete nouns only — no passive voice, no abstract words.
- Minimum 8 scenes, maximum 20 scenes.
- timestamps in seconds, incrementing.
- meta values must be numerically plausible given the actual scene content and a ${cfg.wpm} WPM narration pace.

Topic deduction:
- Read the entire research document and deduce the single, punchy, high-retention short-form video topic/title it implies.
- Populate the top-level "topic" field with that title. It must be a sibling of "variantId", not nested inside scenes or meta.`;
}

export class ScriptwriterAgent {
  async generateVariants(
    researchDoc: string
  ): Promise<{ topic: string; variants: Record<string, Script> }> {
    const [suspense, action, interactive] = await Promise.all([
      this.generateVariant(
        "variant_1_suspense",
        VARIANT_PROMPTS.variant_1_suspense,
        researchDoc
      ),
      this.generateVariant(
        "variant_2_action",
        VARIANT_PROMPTS.variant_2_action,
        researchDoc
      ),
      this.generateVariant(
        "variant_3_interactive",
        VARIANT_PROMPTS.variant_3_interactive,
        researchDoc
      ),
    ]);

    return {
      topic: suspense.topic || action.topic || interactive.topic || "",
      variants: {
        [suspense.script.variantId]: suspense.script,
        [action.script.variantId]: action.script,
        [interactive.script.variantId]: interactive.script,
      },
    };
  }

  async reviseScript(
    currentScript: Script,
    userFeedback: string,
    frameworkType: string
  ): Promise<Script> {
    const cfg = VARIANT_PROMPTS[frameworkType] ?? VARIANT_PROMPTS["variant_1_suspense"];

    const sceneMatrix = currentScript.scenes.map((s) => ({
      sceneId:     s.sceneId,
      visual:      { action: s.visual.action, asset: s.visual.asset, transition: s.visual.transition, timestamp: s.visual.timestamp },
      audio:       { text: s.audio.text, emphasis: s.audio.emphasis, pauseAfter: s.audio.pauseAfter, timestamp: s.audio.timestamp },
      speakerId:   s.speakerId,
      voicePreset: s.voicePreset,
    }));

    const hostAName = process.env.HOST_A_NAME || "Kamal";
    const hostBName = process.env.HOST_B_NAME || "Anurag";

    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `You are a video script editor. Apply the user's feedback to the dual-column AV script matrix below while strictly obeying the active framework constraints.

Framework: ${cfg.framework} — ${cfg.wpm} WPM target
${cfg.instructions}

Host personas (preserve on every edited line):
- host_A = ${hostAName} (The Guide): Socratic questioning, hedges ("perhaps"), validates host_B's points before shifting focus.
- host_B = ${hostBName} (The Scholar): objective facts, precise literal descriptions, systems thinking — no hedging.

User feedback to apply:
"${userFeedback}"

Current script (${currentScript.scenes.length} scenes):
${JSON.stringify(sceneMatrix, null, 2)}

Rules:
- Preserve the exact same number of scenes and sceneId values.
- Preserve each scene's existing speakerId/voicePreset unless the feedback explicitly asks to reassign a line to the other host.
- All visual.action values: active present tense, concrete nouns only — no passive voice, no abstract words.
- Recalculate timestamps so each scene's timestamp equals the cumulative sum of prior scenes' speech duration + pauseAfter.
- audio.pauseAfter: 0.5 at sentence boundaries, 0 mid-sentence.
- Return a single JSON object matching the "${currentScript.variantId}" variant with framework "${cfg.framework}" and the same scene structure as the input.`,
      config: {
        responseMimeType: "application/json",
        responseSchema: SCRIPT_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const parsed = extractJson<unknown>(raw);
    const revised = ScriptSchema.parse(parsed);
    const recomputed = computeMeta(revised.scenes, cfg.wpm);
    return { ...revised, meta: recomputed };
  }

  private async generateVariant(
    variantId: string,
    cfg: { framework: string; wpm: number; instructions: string },
    researchDoc: string
  ): Promise<{ script: Script; topic: string }> {
    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `Research document:\n${researchDoc}`,
      config: {
        systemInstruction: buildSystemPrompt(variantId, cfg),
        responseMimeType: "application/json",
        responseSchema: SCRIPT_WITH_TOPIC_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const parsed = extractJson<Record<string, unknown>>(raw);
    const topic = typeof parsed.topic === "string" ? parsed.topic : "";
    const script = ScriptSchema.parse(parsed);

    // Recompute meta from actual scene content to guarantee accuracy
    const recomputed = computeMeta(script.scenes, cfg.wpm);
    return { script: { ...script, meta: recomputed }, topic };
  }

  async interpretTimelinePatch(
    fullDraft: ScriptDraft,
    chatCommand: string
  ): Promise<{ targetSceneId: string; updatedScript: Script }> {
    // Identify the active variant; fall back to first available
    const activeVariantKey = Object.keys(fullDraft.variants)[0];
    const activeScript = fullDraft.variants[activeVariantKey];
    if (!activeScript) throw new Error("Draft has no script variant");

    const wpm = activeScript.meta.targetWpm;

    const sceneIndex = activeScript.scenes.map((s) => ({
      sceneId:     s.sceneId,
      visualSnip:  s.visual.action.slice(0, 80),
      audioSnip:   s.audio.text.slice(0, 80),
      timestamp:   s.visual.timestamp,
      speakerId:   s.speakerId,
    }));

    const hostAName = process.env.HOST_A_NAME || "Kamal";
    const hostBName = process.env.HOST_B_NAME || "Anurag";

    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `You are a video timeline patch editor. A user has typed a conversational edit command. Your job:
1. Identify which single scene the command refers to (use keyword match, temporal reference, or positional proximity against the scene index).
2. Apply the change to ONLY that scene's visual.action or audio.text (or both if the command touches both columns).
3. Return the FULL script matrix with every other scene unchanged.

Host personas (preserve on the edited line):
- host_A = ${hostAName} (The Guide): Socratic questioning, hedges ("perhaps"), validates host_B's points before shifting focus.
- host_B = ${hostBName} (The Scholar): objective facts, precise literal descriptions, systems thinking — no hedging.

Visual column rules (always apply):
- active present-tense verb + concrete noun (e.g. "Pie chart slices fly apart revealing 62% gap" not "show breakdown")
- No passive voice. No abstract nouns.

Audio column rules:
- Conversational spoken language only. No formal prose.
- audio.pauseAfter: 0.5 at sentence boundaries, 0 mid-sentence.
- Preserve every scene's existing speakerId/voicePreset unless the command explicitly asks to reassign the line to the other host.

User command: "${chatCommand}"

Scene index (for target identification):
${JSON.stringify(sceneIndex, null, 2)}

Full current script:
${JSON.stringify(activeScript, null, 2)}

Respond with the matched sceneId and the full updated script object (variantId, framework, scenes[], meta{}).`,
      config: {
        responseMimeType: "application/json",
        responseSchema: TIMELINE_PATCH_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const parsed = extractJson<{ targetSceneId: string; updatedScript: unknown }>(raw);

    const updatedScript = ScriptSchema.parse(parsed.updatedScript);
    const recomputed = computeMeta(updatedScript.scenes, wpm);

    return {
      targetSceneId: String(parsed.targetSceneId),
      updatedScript: { ...updatedScript, meta: recomputed },
    };
  }
}
