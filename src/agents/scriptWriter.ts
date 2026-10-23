import { z } from "zod";
import type { ScriptDraft, StyleType } from "../pipeline/db";
import { getActiveVariant } from "../pipeline/db";
import { getStyleSpec, narratorModeForStyle, resolveStyleType, type NarratorMode } from "../pipeline/styleSpec";
import { getPlatformSpec } from "../pipeline/platformSpec";
import { getDeliveryTarget, scriptGuidance } from "../pipeline/deliverySpec";
import { getRelevantLessons, formatLessonsBlock } from "../pipeline/agentMemory";
import { callGemini } from "../core/geminiRetry";
import { zodToGemini } from "../core/zodToGemini";
import { logger } from "../core/logger";
import type { ResearchPack, WebContext } from "./researcher/schemas";

export type { NarratorMode };
export { narratorModeForStyle };

// ── Zod schemas (SINGLE source of truth — Gemini schemas derived via zodToGemini) ──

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

// Derived Gemini schemas (auto-generated from Zod — never maintain manually)
const SCRIPT_GEMINI = zodToGemini(ScriptSchema);

const ScriptWithTopicSchema = ScriptSchema.extend({ topic: z.string() });
const SCRIPT_WITH_TOPIC_GEMINI = zodToGemini(ScriptWithTopicSchema);

const TimelinePatchSchema = z.object({
  targetSceneId: z.string(),
  updatedScript: ScriptSchema,
});
const TIMELINE_PATCH_GEMINI = zodToGemini(TimelinePatchSchema);

// ── Input sanitization ──

function sanitizeInput(text: string, maxLen = 2000): string {
  return text
    .slice(0, maxLen)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "") // strip control chars
    .trim();
}

// ── Meta computation ──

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

// Per-duration word-count budgets
const WORD_BUDGET_TABLE = `Word-count budget by total video length (Hook / Body-or-Agitation-Solution / CTA):
- ~30s video, ~75 words total: Hook 15 words / Body 45 words / CTA 15 words.
- ~60s video, ~150 words total: Hook 25 words / Agitation 40 words / Solution 60 words / CTA 25 words.
- ~90s video, ~225 words total: Hook 38 words / Agitation 60 words / Solution 90 words / CTA 37 words.
- ~120s video, ~300 words total: Hook 50 words / Agitation 80 words / Solution 120 words / CTA 50 words.
- ~300s video, ~750 words total: Hook 60 words / Body 630 words / Close 60 words.
- ~600s video, ~1500 words total: Hook 80 words / Body 1340 words / Close 80 words.
On the two long rows the body is several teaching sections, not one stretch of prose: give each key point its own scene of 15-30 seconds, and let scenes run long rather than adding more of them.
Estimate your own total spoken word count from your planned scene count and pacing, pick the nearest row above (interpolate if you land between two), and allocate words across scenes so each section hits its budget — don't let the middle section balloon at the CTA's expense.
CTA rule (non-negotiable): the FINAL scene's audio.text must contain an explicit, concrete call-to-action (e.g. "follow for part two," "try this today," "comment your result") — never end on a passive summary line with no directive.`;

// ── Human-craft guidance (editor's ear, not template-filling) ──
// Shared across full-script generation and revision. Kept out of the framework-specific
// blocks so it's defined once and doesn't drift between variant_1/2/3/revise/patch.

const PAUSE_CRAFT = `Pause craft — vary audio.pauseAfter by function, never default to one flat number:
- 0.15-0.25s: a micro-beat breath inside a longer thought, not a full stop.
- 0.4-0.5s: standard sentence-boundary pause.
- 0.8-1.2s: a dramatic hold — after a reveal, a shocking number, a rhetorical question, or right before the CTA lands.
- 0s: only for back-to-back rapid-delivery beats where the framework explicitly calls for speed.`;

const EMPHASIS_CRAFT = `Emphasis: for every scene, put the 1-2 words in audio.text a voice actor would naturally stress into the "emphasis" array — the number, the contrast, or the emotional peak of the line (e.g. ["40 percent"] for "This dropped 40 percent in a week", not a random word). Never leave emphasis empty on a scene that contains a number, contradiction, or key claim.`;

const TRANSITION_CRAFT = `Transition choice (visual.transition) — pick with intent, never default to "cut" out of habit:
- cut: default continuity between related beats.
- smash_cut: land a punchline, shock stat, or narrative turn — abrupt and jarring on purpose.
- dissolve: a mood or time shift, softening between emotionally different beats.
- wipe: a hard topic pivot to a new sub-idea.
- ping: sharp pattern-interrupt to fight sensory adaptation — use sparingly (roughly every 12-15s of runtime), not every scene.`;

const RHYTHM_CRAFT = `Sentence rhythm: vary sentence length on purpose — a short punchy line to land a point, then one longer line that builds or explains it. Never write three consecutive scenes with the same sentence length/shape; uniform cadence reads as generated, not written.`;

const BANNED_PHRASES_CRAFT = `Never use these generic phrases or close variants of them: "in today's fast-paced world", "let's dive in", "it's important to note that", "in conclusion", "buckle up", "without further ado", "in this video we will". If a sentence needs one of these to make sense, rewrite the sentence instead.`;

const CALLBACK_CRAFT = `Callback close: the CTA line should echo an image, phrase, or word from the opening hook — closing the loop the hook opened, not just summarizing. That's what makes an ending feel earned instead of tacked on.`;

// Full craft block for whole-script generation/revision.
const CRAFT_GUIDANCE = `${PAUSE_CRAFT}

${EMPHASIS_CRAFT}

${TRANSITION_CRAFT}

${RHYTHM_CRAFT}

${BANNED_PHRASES_CRAFT}

${CALLBACK_CRAFT}`;

// Lighter craft block for single-scene patches — pause/emphasis still apply, but rhythm/callback/transition-variety
// are whole-script concerns that don't make sense to reconsider for one isolated scene edit.
const PATCH_CRAFT_GUIDANCE = `${PAUSE_CRAFT}

${EMPHASIS_CRAFT}`;

// Compresses a verified ResearchPack into the minimum structured signal the script generator
// needs — not the raw pack (cuts tokens) but not just scriptBrief either (keeps the angle,
// spine, claims, and guardrails that were computed and would otherwise be thrown away).
function buildWebContextBlock(webContext?: WebContext | null): string {
  if (!webContext?.summary) return "";
  return `\n\n[LIVE WEB CONTEXT — as of ${webContext.asOf}. NOT verified against the source material above.
Use only for framing or current-events color — never state as an established fact something only this section mentions.
Every sentence of the narration is checked against the source material afterwards; a claim found only here fails that check.]
${webContext.summary}`;
}

/**
 * How much raw document the fallback path may send.
 *
 * The fallback (researcher failed, script written from raw text) used to send
 * the whole document verbatim. A real 36,426-character upload then timed out
 * all three variants at 3 x 30s and returned "All script variant generations
 * failed" — the upload looked simply broken.
 *
 * The failure compounds, which is what makes it worth a constant: the harder a
 * document is, the likelier the researcher fails on it, so the likelier this
 * path runs — and hard documents are usually the long ones.
 */
const MAX_RAW_RESEARCH_CHARS = 14_000;

/**
 * Head and tail, not a plain prefix. Long-form research states its thesis at
 * the top and its conclusions at the bottom; a prefix cut keeps the setup and
 * throws away the payoff.
 */
export function capRawResearch(text: string, limit = MAX_RAW_RESEARCH_CHARS): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.65);
  const tail = limit - head;
  const omitted = text.length - limit;
  return `${text.slice(0, head)}

[... ${omitted} characters omitted from the middle of this document ...]

${text.slice(-tail)}`;
}

function buildResearchContextBlock(research: ResearchPack | string, webContext?: WebContext | null): string {
  if (typeof research === "string") {
    return `Research document:\n${capRawResearch(research)}${buildWebContextBlock(webContext)}`;
  }

  const beats = research.narrativeSpine?.beats ?? [];
  const spineLines = beats
    .map((b) => `  - [${b.role}${b.mustInclude ? ", MUST INCLUDE" : ""}] ${b.point}`)
    .join("\n");

  const highValueClaims = (research.claims ?? [])
    .filter((c) => c.visualPotential === "high" || c.risk !== "none")
    .map((c) => `  - (${c.risk}) ${c.text}`)
    .join("\n");

  const doNotClaim = (research.doNotClaim ?? []).length
    ? `\nDo NOT claim (hard constraint): ${research.doNotClaim.join("; ")}`
    : "";
  const contentWarnings = (research.contentWarnings ?? []).length
    ? `\nContent warnings to handle carefully: ${research.contentWarnings.join("; ")}`
    : "";
  const terms = (research.termsToDefine ?? []).length
    ? `\nDefine somewhere in the script: ${research.termsToDefine.join(", ")}`
    : "";
  const numbers = (research.numbersWorthShowing ?? []).length
    ? `\nSurface these numbers visually: ${research.numbersWorthShowing.join(", ")}`
    : "";

  return `Verified research brief:
${research.scriptBrief}

Primary angle: ${research.primaryAngle.label} — ${research.primaryAngle.rationale}
Opening hook to build scene 1 around: "${research.primaryAngle.retentionHook}" (emotional tone: ${research.primaryAngle.emotionalTone})

Narrative spine — use as the structural skeleton for scene order (MUST INCLUDE beats cannot be dropped):
${spineLines || "  (none provided)"}

High-value / higher-risk claims to ground scenes in (cite naturally, don't just restate the number in isolation):
${highValueClaims || "  (none flagged)"}
${doNotClaim}${contentWarnings}${terms}${numbers}

Hook must land by ${research.platformFit?.hookMustLandBySeconds ?? 3}s of runtime. CTA style: ${research.platformFit?.ctaStyle ?? "direct"}.${buildWebContextBlock(webContext)}`;
}

const VARIANT_PROMPTS: Record<
  string,
  { framework: string; wpm: number; instructions: string }
> = {
  variant_1_suspense: {
    framework: "Parveen Kumar",
    wpm: 140,
    instructions: `Framework: Parveen Kumar — Curiosity-Gap / Suspense. Classical structure: PAS (Problem–Agitate–Solution) with a curiosity-gap opening.
Rules:
- Open with a DEEP CURIOSITY GAP: pose an unresolved question or striking contradiction. Never state the answer in the first scene. This opening IS the "Problem."
- Conversational wording only — write exactly as you would say it aloud to a friend.
- Pattern-interrupt visual scene changes or sharp camera PING transitions every 12-15 seconds to fight sensory adaptation.
- Each visual.action must be written in active present tense with concrete nouns (e.g., "Graph bars spike upward past the 400% mark" not "show growth").
- Target 140 WPM narration pace.

${WORD_BUDGET_TABLE}`,
  },
  variant_2_action: {
    framework: "Kallaway",
    wpm: 160,
    instructions: `Framework: Kallaway — Click Confirmation / Action-First. Classical structure: direct-response Hook-Body-CTA.
Rules:
- STRICT Click Confirmation rule: within the first 3 seconds of visual track, explicitly show the exact thumbnail graphic that the viewer clicked on (e.g., "Thumbnail graphic: bold red text '$10K in 30 Days' fades in over face-cam frame").
- Fast-paced, punchy sentence construction — no filler words, no hedging.
- Each visual.action must be written in active present tense with concrete nouns.
- Target 160 WPM narration pace — deliver information rapidly.

${WORD_BUDGET_TABLE}`,
  },
  variant_3_interactive: {
    framework: "AniThing",
    wpm: 130,
    instructions: `Framework: AniThing — Avatar-Interactive / Theatrical. Classical structure: abbreviated Hero's Journey (Ordinary World → Call to Adventure → Transformation → Return with the lesson).
Rules:
- The digital avatar MUST physically interact with presentation elements every scene: pointing directly at data visualizations, wiping text overlays off the screen with an arm swipe, underlining words with a finger.
- visual.action must specify the avatar body gesture and the UI element being touched/manipulated using concrete nouns (e.g., "Avatar right hand sweeps the bar chart label off the frame to the left").
- Theatrical pacing — let dramatic statements land before continuing.
- Target 130 WPM narration pace.

${WORD_BUDGET_TABLE}`,
  },
};

function buildSystemPrompt(
  variantId: string,
  cfg: { framework: string; wpm: number; instructions: string },
  styleType: StyleType,
  platform?: string,
  deliveryPreset?: string
): string {
  const spec = getStyleSpec(styleType);
  const delivery = getDeliveryTarget(deliveryPreset);
  const [minScenes, maxScenes] = spec.sceneCountRange;
  const platformSpec = getPlatformSpec(platform);
  const [minSeconds, maxSeconds] = platformSpec.targetDurationRange;

  return `You are a professional video script architect. Enforce the following framework rules without exception.

${cfg.instructions}

Target platform: ${platformSpec.label}.
- Aim for a total video length (speech + pauses) between ${minSeconds} and ${maxSeconds} seconds — pick a scene count within this style's own range (${minScenes}-${maxScenes} scenes) that naturally lands your total duration in that window, favoring the low end of the scene-count range if the platform's window is short.
- ${platformSpec.pacingNote}${platformSpec.requiresCta ? "" : "\n- Ending rule for this platform (overrides the CTA rule above): the final scene recaps the key ideas and gives no call to action."}
- Use this duration window (not the raw scene-count range alone) to pick the nearest row in the word-count budget table above.

${spec.promptGuidance()}
${delivery.audio ? "" : `
${scriptGuidance(delivery)}
`}
${CRAFT_GUIDANCE}

${formatLessonsBlock(getRelevantLessons({ styleType, framework: cfg.framework, platform: platformSpec.id, agent: "scriptWriter" }, 5))}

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
- Minimum ${minScenes} scenes, maximum ${maxScenes} scenes.
- timestamps in seconds, incrementing.
- meta values must be numerically plausible given the actual scene content and a ${cfg.wpm} WPM narration pace.

Topic deduction:
- Read the entire research document and deduce the single, punchy, high-retention short-form video topic/title it implies.
- Populate the top-level "topic" field with that title. It must be a sibling of "variantId", not nested inside scenes or meta.`;
}

export class ScriptwriterAgent {
  async generateVariants(
    research: ResearchPack | string,
    styleType?: string,
    platform?: string,
    webContext?: WebContext | null,
    deliveryPreset?: string,
    /** Charges every variant's Gemini call to this draft. */
    draftId?: string
  ): Promise<{ topic: string; variants: Record<string, Script> }> {
    const resolvedStyle = resolveStyleType(styleType);

    // Use Promise.allSettled — partial success is better than total failure
    const results = await Promise.allSettled([
      this.generateVariant("variant_1_suspense", VARIANT_PROMPTS.variant_1_suspense, research, resolvedStyle, platform, webContext, deliveryPreset, draftId),
      this.generateVariant("variant_2_action", VARIANT_PROMPTS.variant_2_action, research, resolvedStyle, platform, webContext, deliveryPreset, draftId),
      this.generateVariant("variant_3_interactive", VARIANT_PROMPTS.variant_3_interactive, research, resolvedStyle, platform, webContext, deliveryPreset, draftId),
    ]);

    const variants: Record<string, Script> = {};
    let topic = "";

    for (const result of results) {
      if (result.status === "fulfilled") {
        const { script, topic: t } = result.value;
        variants[script.variantId] = script;
        if (!topic && t) topic = t;
      } else {
        logger.error({ error: result.reason?.message ?? "unknown" }, "Variant generation failed");
      }
    }

    if (Object.keys(variants).length === 0) {
      throw new Error("All script variant generations failed");
    }

    return { topic, variants };
  }

  async reviseScript(
    currentScript: Script,
    userFeedback: string,
    frameworkType: string,
    styleType: StyleType,
    /** Charges this revision to the draft it belongs to. */
    draftId?: string
  ): Promise<Script> {
    const cfg = VARIANT_PROMPTS[frameworkType] ?? VARIANT_PROMPTS["variant_1_suspense"];
    const narratorMode = narratorModeForStyle(styleType);
    const safeFeedback = sanitizeInput(userFeedback);

    const sceneMatrix = currentScript.scenes.map((s) => ({
      sceneId:     s.sceneId,
      visual:      { action: s.visual.action, asset: s.visual.asset, transition: s.visual.transition, timestamp: s.visual.timestamp },
      audio:       { text: s.audio.text, emphasis: s.audio.emphasis, pauseAfter: s.audio.pauseAfter, timestamp: s.audio.timestamp },
      speakerId:   s.speakerId,
      voicePreset: s.voicePreset,
    }));

    const hostAName = process.env.HOST_A_NAME || "Kamal";
    const hostBName = process.env.HOST_B_NAME || "Anurag";

    const narratorRule = narratorMode === "dual"
      ? `Host personas (preserve on every edited line):
- host_A = ${hostAName} (The Guide): Socratic questioning, hedges ("perhaps"), validates host_B's points before shifting focus.
- host_B = ${hostBName} (The Scholar): objective facts, precise literal descriptions, systems thinking — no hedging.
- Preserve each scene's existing speakerId/voicePreset unless the feedback explicitly asks to reassign a line to the other host.`
      : `This is a SINGLE-narrator script — every scene's speakerId MUST stay "host_A" and voicePreset MUST stay "guide_energetic". NEVER assign speakerId to "host_B" under any circumstances, even if the feedback seems to ask for it — there is only one narrator in this style.`;

    const parsed = await callGemini<Script>({
      draftId,
      agentName: "scriptWriter",
      action: "revise_script",
      contents: `You are a video script editor. Apply the user's feedback to the dual-column AV script matrix below while strictly obeying the active framework constraints.

Framework: ${cfg.framework} — ${cfg.wpm} WPM target
${cfg.instructions}

${narratorRule}

${CRAFT_GUIDANCE}

User feedback to apply:
"${safeFeedback}"

Current script (${currentScript.scenes.length} scenes):
${JSON.stringify(sceneMatrix, null, 2)}

Rules:
- Preserve the exact same number of scenes and sceneId values.
- All visual.action values: active present tense, concrete nouns only — no passive voice, no abstract words.
- Recalculate timestamps so each scene's timestamp equals the cumulative sum of prior scenes' speech duration + pauseAfter.
- Return a single JSON object matching the "${currentScript.variantId}" variant with framework "${cfg.framework}" and the same scene structure as the input.`,
      responseSchema: SCRIPT_GEMINI,
    }, ScriptSchema);

    // Hard clamp narrator mode
    const scenes = narratorMode === "single"
      ? parsed.scenes.map((s) => ({ ...s, speakerId: "host_A" as const, voicePreset: "guide_energetic" }))
      : parsed.scenes;

    const recomputed = computeMeta(scenes, cfg.wpm);
    return { ...parsed, scenes, meta: recomputed };
  }

  private async generateVariant(
    variantId: string,
    cfg: { framework: string; wpm: number; instructions: string },
    research: ResearchPack | string,
    styleType: StyleType,
    platform?: string,
    webContext?: WebContext | null,
    deliveryPreset?: string,
    draftId?: string
  ): Promise<{ script: Script; topic: string }> {
    const narratorMode = narratorModeForStyle(styleType);

    const parsed = await callGemini<z.infer<typeof ScriptWithTopicSchema>>({
      draftId,
      agentName: "scriptWriter",
      action: "generate_variant",
      // The longest prompt this codebase sends. The 30s default aborted all
      // three variants on a real 36k-character upload; successful calls on the
      // same document were measured in the 25-40s range, so 30s was sitting
      // right on the boundary and failing whenever the model ran long.
      timeoutMs: 90_000,
      systemInstruction: buildSystemPrompt(variantId, cfg, styleType, platform, deliveryPreset),
      contents: buildResearchContextBlock(research, webContext),
      responseSchema: SCRIPT_WITH_TOPIC_GEMINI,
    }, ScriptWithTopicSchema);

    const topic = parsed.topic ?? "";
    const script = ScriptSchema.parse(parsed);

    // Single-narrator: force one speaker even if the model slips into dialogue.
    const scenes = narratorMode === "single"
      ? script.scenes.map((s) => ({ ...s, speakerId: "host_A" as const, voicePreset: "guide_energetic" }))
      : script.scenes;

    // Recompute meta from actual scene content to guarantee accuracy
    const recomputed = computeMeta(scenes, cfg.wpm);
    return { script: { ...script, scenes, meta: recomputed }, topic };
  }

  async interpretTimelinePatch(
    fullDraft: ScriptDraft,
    chatCommand: string
  ): Promise<{ targetSceneId: string; updatedScript: Script }> {
    const safeCommand = sanitizeInput(chatCommand);

    // The variant the user selected in the editor (falls back to insertion order).
    const activeScript = getActiveVariant(fullDraft);
    if (!activeScript) throw new Error("Draft has no script variant");

    const wpm = activeScript.meta.targetWpm;
    const narratorMode = narratorModeForStyle(fullDraft.visualConfig.styleType);

    const sceneIndex = activeScript.scenes.map((s) => ({
      sceneId:     s.sceneId,
      visualSnip:  s.visual.action.slice(0, 80),
      audioSnip:   s.audio.text.slice(0, 80),
      timestamp:   s.visual.timestamp,
      speakerId:   s.speakerId,
    }));

    const hostAName = process.env.HOST_A_NAME || "Kamal";
    const hostBName = process.env.HOST_B_NAME || "Anurag";

    const narratorRule = narratorMode === "dual"
      ? `Host personas (preserve on the edited line):
- host_A = ${hostAName} (The Guide): Socratic questioning, hedges ("perhaps"), validates host_B's points before shifting focus.
- host_B = ${hostBName} (The Scholar): objective facts, precise literal descriptions, systems thinking — no hedging.
- Preserve every scene's existing speakerId/voicePreset unless the command explicitly asks to reassign the line to the other host.`
      : `This is a SINGLE-narrator script — every scene's speakerId MUST stay "host_A" and voicePreset MUST stay "guide_energetic". NEVER assign speakerId to "host_B" under any circumstances, even if the command seems to ask for it — there is only one narrator in this style.`;

    const parsed = await callGemini<{ targetSceneId: string; updatedScript: unknown }>({
      draftId: fullDraft.id,
      agentName: "scriptWriter",
      action: "patch_scene",
      contents: `You are a video timeline patch editor. A user has typed a conversational edit command. Your job:
1. Identify which single scene the command refers to (use keyword match, temporal reference, or positional proximity against the scene index).
2. Apply the change to ONLY that scene's visual.action or audio.text (or both if the command touches both columns).
3. Return the FULL script matrix with every other scene unchanged.

${narratorRule}

Visual column rules (always apply):
- active present-tense verb + concrete noun (e.g. "Pie chart slices fly apart revealing 62% gap" not "show breakdown")
- No passive voice. No abstract nouns.

Audio column rules:
- Conversational spoken language only. No formal prose.
${PATCH_CRAFT_GUIDANCE}

User command: "${safeCommand}"

Scene index (for target identification):
${JSON.stringify(sceneIndex, null, 2)}

Full current script:
${JSON.stringify(activeScript, null, 2)}

Respond with the matched sceneId and the full updated script object (variantId, framework, scenes[], meta{}).`,
      responseSchema: TIMELINE_PATCH_GEMINI,
    });

    const updatedScript = ScriptSchema.parse(parsed.updatedScript);

    // Hard clamp
    const scenes = narratorMode === "single"
      ? updatedScript.scenes.map((s) => ({ ...s, speakerId: "host_A" as const, voicePreset: "guide_energetic" }))
      : updatedScript.scenes;

    const recomputed = computeMeta(scenes, wpm);

    return {
      targetSceneId: String(parsed.targetSceneId),
      updatedScript: { ...updatedScript, scenes, meta: recomputed },
    };
  }
}
