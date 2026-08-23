import type { StyleType } from "./db";

// Single source of truth for "what does each video style need." Everything
// downstream (script prompts, style-plan validation, render options, which
// UI panels matter) reads from here instead of re-deriving its own per-style
// logic — the fragmentation of that logic across scriptWriter/server/
// dashboard is exactly how a whiteboard draft once rendered with a leftover
// two-host script with nothing catching the mismatch.

export type NarratorMode = "single" | "dual";
export type CanvasSize = "9:16" | "16:9";
export type QualityPreset = "fast" | "hq";

export interface PlanValidationResult {
  valid: boolean;
  error?: string;
}

export interface StyleSpec {
  id: StyleType;
  label: string;
  narratorMode: NarratorMode;
  // Style-specific block spliced into scriptWriter's system prompt, on top of
  // the chosen framework's pacing rules. A function (not a static string) so
  // the dual-host block can read HOST_A_NAME/HOST_B_NAME fresh at call time
  // rather than at module-load time (avoids the dotenv-import-order fragility
  // other agents already have — see server/index.ts's config() comment).
  promptGuidance(): string;
  // One-line pitch used by both recommendStyle() and recommendStyleFromResearch()
  // so the two rubrics can never drift apart.
  recommendationRubric: string;
  sceneCountRange: [number, number];
  allowedCanvasSizes: CanvasSize[];
  allowedQualityPresets: QualityPreset[];
  // Presenter's HeyGen voice replaces whatever ElevenLabs would produce — no
  // point cloning/generating a voice that's never heard in the final render.
  needsVoiceCloning: boolean;
  // Only stock_footage's PiP compositor (videoRenderer.ts renderScenePiP)
  // actually consumes a Sync.so lip-synced clip.
  supportsLipSync: boolean;
  // Base "personality" for this style's background score — anchors the music
  // brief the composer agent builds (then refined by the script's topic/mood).
  musicPersonality: string;
  validatePlan(plan: unknown): PlanValidationResult;
}

function hasNonEmptyScenes(plan: unknown): plan is { scenes: Array<Record<string, unknown>> } {
  return (
    !!plan &&
    typeof plan === "object" &&
    Array.isArray((plan as { scenes?: unknown }).scenes) &&
    (plan as { scenes: unknown[] }).scenes.length > 0
  );
}

export const STYLE_SPECS: Record<StyleType, StyleSpec> = {
  presenter: {
    id: "presenter",
    label: "Presenter",
    narratorMode: "single",
    promptGuidance: () => `Single-narrator talking-head format (applies on top of the framework rules above):
- Write the entire script as ONE clear, engaging narrator speaking directly to camera — a focused monologue delivered by an on-screen presenter avatar, NOT a two-person dialogue or interview.
- Every scene's "speakerId" MUST be "host_A" and every "voicePreset" MUST be "guide_energetic". Never use "host_B" or "scholar_analytical". No second host, no back-and-forth, no question/answer between hosts.
- There IS an on-screen presenter (an AI avatar) speaking every line — write with that natural, direct-to-camera delivery in mind.
- visual.action MUST describe the concrete ON-SCREEN CONCEPT/B-roll to illustrate for that line — the object/scene/diagram the viewer should picture behind or alongside the presenter (e.g. "Ancient sealed honey jar resting inside a stone tomb") in active present tense with concrete nouns.`,
    recommendationRubric: "presenter: a talking on-screen host/avatar explaining to camera. Best for personal takes, opinion, authority, announcements.",
    sceneCountRange: [8, 20],
    allowedCanvasSizes: ["9:16", "16:9"],
    allowedQualityPresets: ["hq"],
    needsVoiceCloning: false,
    supportsLipSync: false,
    musicPersonality: "a confident, modern corporate underscore — clean piano/synth, steady motivational pulse, understated so it sits behind a speaker",
    validatePlan(plan) {
      const p = (plan ?? {}) as { avatarId?: string; voiceId?: string };
      const avatarId = p.avatarId || process.env.HEYGEN_AVATAR_ID;
      const voiceId = p.voiceId || process.env.HEYGEN_VOICE_ID;
      if (!avatarId || !voiceId) {
        return { valid: false, error: "Pick a HeyGen avatar and voice (or set HEYGEN_AVATAR_ID / HEYGEN_VOICE_ID)." };
      }
      return { valid: true };
    },
  },

  whiteboard: {
    id: "whiteboard",
    label: "Whiteboard",
    narratorMode: "single",
    promptGuidance: () => `Single-narrator whiteboard-explainer format (applies on top of the framework rules above):
- Write the entire script as ONE clear, engaging narrator speaking directly to the viewer — a focused explainer monologue, NOT a two-person dialogue or interview.
- Every scene's "speakerId" MUST be "host_A" and every "voicePreset" MUST be "guide_energetic". Never use "host_B" or "scholar_analytical". No second host, no back-and-forth, no question/answer between hosts.
- Structure each scene around ONE concrete, drawable idea — a single object/concept simple enough to sketch as an icon on a whiteboard (e.g. a pyramid, a jar, a droplet). Avoid cramming multiple ideas into one scene; a whiteboard beat needs time for the hand to draw.
- visual.action MUST describe the concrete ON-SCREEN CONCEPT to illustrate for that line — the object/scene/diagram the viewer should picture (e.g. "Ancient sealed honey jar resting inside a stone tomb", "Water droplets evaporating off a warm surface") in active present tense with concrete nouns. Do NOT describe a host's gestures — there is no on-screen presenter.`,
    recommendationRubric: "whiteboard: hand-drawn doodles + text drawn on a white canvas. Best for teaching a concept, how-it-works explainers, step-by-step.",
    sceneCountRange: [6, 14],
    allowedCanvasSizes: ["9:16", "16:9"],
    allowedQualityPresets: ["fast", "hq"],
    needsVoiceCloning: true,
    supportsLipSync: false,
    musicPersonality: "a light, playful, curious explainer bed — gentle marimba and soft ukulele/plucked strings, warm and friendly, moderate tempo",
    validatePlan(plan) {
      if (!hasNonEmptyScenes(plan)) {
        return { valid: false, error: "Whiteboard plan is missing or incomplete — call generate-style-plan again before confirming." };
      }
      const hasCards = plan.scenes.every((s) => Array.isArray(s.cards) && s.cards.length > 0);
      if (!hasCards) {
        return { valid: false, error: "Whiteboard plan is missing or incomplete — call generate-style-plan again before confirming." };
      }
      return { valid: true };
    },
  },

  typography: {
    id: "typography",
    label: "Typography",
    narratorMode: "single",
    promptGuidance: () => `Single-narrator kinetic-typography format (applies on top of the framework rules above):
- Write the entire script as ONE clear, engaging narrator speaking directly to the viewer — a focused explainer monologue, NOT a two-person dialogue or interview.
- Every scene's "speakerId" MUST be "host_A" and every "voicePreset" MUST be "guide_energetic". Never use "host_B" or "scholar_analytical". No second host, no back-and-forth, no question/answer between hosts.
- Favor SHORT, punchy, quotable sentences over long explanatory ones — every line is displayed on-screen as large animated words, so density and rhythm matter more than exposition. Break longer thoughts into multiple short scenes rather than one dense one.
- audio.emphasis MUST list the 1-3 highest-impact words/phrases in that scene's line — these are the words that get visually highlighted on screen, so pick genuinely load-bearing words, not filler.
- visual.action MUST describe the concrete ON-SCREEN CONCEPT to illustrate for that line — the object/scene/diagram the viewer should picture (e.g. "Ancient sealed honey jar resting inside a stone tomb") in active present tense with concrete nouns. Do NOT describe a host's gestures — there is no on-screen presenter.`,
    recommendationRubric: "typography: bold animated words over a motion background, no face. Best for punchy hooks, quotes, lists, fast facts.",
    sceneCountRange: [10, 24],
    allowedCanvasSizes: ["9:16", "16:9"],
    allowedQualityPresets: ["fast", "hq"],
    needsVoiceCloning: true,
    supportsLipSync: false,
    musicPersonality: "a punchy, energetic electronic bed — driving beat, bright synths, high momentum to match fast on-screen text",
    validatePlan(plan) {
      if (!hasNonEmptyScenes(plan)) {
        return { valid: false, error: "Typography plan is missing or incomplete — call generate-style-plan again before confirming." };
      }
      return { valid: true };
    },
  },

  // A rendering technique, and therefore a styleType — the same category as
  // whiteboard or typography, unlike a delivery FORMAT such as GIF which stays
  // orthogonal. Being a styleType is also what gets it a script prompt: style is
  // chosen before the script is written, and a photo story needs a different
  // script from a presenter piece. It was a render-step checkbox first, which
  // put the decision after the words it changes.
  photo_story: {
    id: "photo_story",
    label: "Photo Story",
    narratorMode: "single",
    promptGuidance: () => `Photo-story format — one PHOTOGRAPH per scene, with a slow camera move over it (applies on top of the framework rules above):
- There is NO on-screen presenter and no cast. Never describe a host, a person reacting, a gesture, or anyone speaking to camera. Every scene's "speakerId" MUST be "host_A" and every "voicePreset" MUST be "guide_energetic".
- EVERY scene must be illustratable by a SINGLE STILL PHOTOGRAPH. This is the hard constraint of this format and the most common way a script for it fails.
- Therefore visual.action MUST describe a photographable subject: a real place, object, person-as-anonymous-subject, or scene that a camera could capture in one frame. Write it in present tense with concrete nouns, e.g. "A row of gaming PCs glowing in a dark cafe".
- NEVER ask for something a photograph cannot be: no animated graphics, no UI or dashboards, no charts building, no counters ticking, no diagrams, no split screens, no text overlays, no "montage" and no "timelapse". If a beat can only be shown as motion graphics, REWRITE THE BEAT around a physical subject that stands for the same idea.
- visual.asset MUST be two to four plain lowercase words naming that subject as a photographer would search for it — "gaming cafe interior", "instant noodles cup", "server room cabinets". Never a host name. Never production words like overlay, animation, graphic, UI, screen, shot or render.
- Abstract ideas still need a physical stand-in. A scene about licensing fees is illustrated by a payment terminal, not by an invoice graphic. Choose the object that a photographer would actually shoot.
- Prefer FEWER, LONGER scenes than the other styles: each photograph is on screen for the whole of its line, and a two-second still feels like a flicker.`,
    recommendationRubric: "photo_story: real photographs with slow camera moves, no presenter and no animation. Best for topics with concrete physical subjects, and for silent looping backgrounds.",
    // Longer holds per image, so fewer of them for the same runtime.
    sceneCountRange: [5, 12],
    // The only style that is genuinely resolution-independent: it composes in
    // ffmpeg rather than in a stage page hand-tuned to 1080x1920.
    allowedCanvasSizes: ["9:16", "16:9"],
    allowedQualityPresets: ["fast", "hq"],
    needsVoiceCloning: true,
    supportsLipSync: false,
    musicPersonality: "a warm, unhurried instrumental bed — soft pads and light percussion that sits under narration without pulling focus from the images",
    validatePlan() {
      // Nothing to validate ahead of time: the pictures are sourced by the
      // photo-story build, which reports what it found rather than pre-planning.
      return { valid: true };
    },
  },

  stock_footage: {
    id: "stock_footage",
    label: "Stock Footage",
    narratorMode: "dual",
    promptGuidance: () => {
      const hostAName = process.env.HOST_A_NAME || "Kamal";
      const hostBName = process.env.HOST_B_NAME || "Anurag";
      return `Dual-narrator conversational format (applies on top of the framework rules above):
- Format the entire script as an engaging, podcast-style conversation between two distinct co-hosts, not two monologues. Every scene's audio.text is spoken by exactly one host, tagged via "speakerId": "host_A" | "host_B".
- host_A = ${hostAName} (The Guide): the process facilitator. Embody the Explorer and Ruler archetypes. Use Socratic questioning, conversational lubricants (hedges like "perhaps", rising intonation), and negative politeness strategies to steer the timeline without being overly authoritarian.
- host_B = ${hostBName} (The Scholar): the content authority. Embody the Sage archetype. Focus heavily on deep data synthesis, precise literal descriptions, and systems thinking (e.g. breaking down complex philosophical frameworks).
- ${hostBName} presents objective facts cleanly, without hedging.
- ${hostAName} must validate ${hostBName}'s positive face using agreement strategies (e.g. "That is exactly the point that emerges when...") before dynamically shifting focus to the next beat.
- Prevent cognitive loops: if ${hostBName}'s scene reads as over-lecturing (dense, unbroken exposition), the following ${hostAName} scene MUST intervene with Socratic clarification — a short pointed question that redirects rather than a passive acknowledgement.
- STRICT ALTERNATION: speakerId MUST flip between "host_A" and "host_B" on every single consecutive scene — no two consecutive scenes may share the same speakerId. Simulate natural back-and-forth banter (question/answer, reaction/elaboration), never a monologue block.
- BACKCHANNEL REALISM: real conversation isn't only full sentences trading off — it has short reactive beats. Roughly every 3rd or 4th scene should be a SHORT reactive interjection (2-6 words) from the listening host, reacting to what was just said before the conversation moves on — e.g. "Wait, seriously?", "Right, that tracks.", "Huh, I never thought of that.", "Exactly my point.", "Okay, that's wild." These interjection beats keep the strict speaker alternation (they're still a scene by the other host), but must feel like a genuine spoken reaction, not a mini-lecture. Do NOT make every scene an interjection — vary the rhythm: mostly substantive beats, punctuated by these short reactions so it breathes like a real talk.
- Set "voicePreset" to "guide_energetic" for every host_A scene and "scholar_analytical" for every host_B scene.
- visual.action MUST open with a physical action cue matching the CURRENT scene's active speaker (e.g. "${hostAName} gestures warmly, leaning in" / "${hostBName} smiles while explaining, hand raised") before the concrete on-screen visual content.`;
    },
    recommendationRubric: "stock_footage: real cinematic footage clips with captions. Best for storytelling, documentary, emotional or scene-driven topics.",
    sceneCountRange: [8, 20],
    allowedCanvasSizes: ["9:16", "16:9"],
    allowedQualityPresets: ["fast", "hq"],
    needsVoiceCloning: true,
    supportsLipSync: true,
    musicPersonality: "a cinematic, emotive score — atmospheric pads, subtle strings and soft percussion, documentary-style, builds gently",
    validatePlan(plan) {
      if (!hasNonEmptyScenes(plan)) {
        return { valid: false, error: "Stock-footage plan is missing or incomplete — call generate-style-plan again before confirming." };
      }
      const hasKeywords = plan.scenes.every((s) => typeof s.keyword === "string" && s.keyword.trim().length > 0);
      if (!hasKeywords) {
        return { valid: false, error: "Stock-footage plan is missing or incomplete — call generate-style-plan again before confirming." };
      }
      return { valid: true };
    },
  },
};

export function getStyleSpec(styleType: StyleType): StyleSpec {
  return STYLE_SPECS[styleType];
}

const VALID_STYLE_TYPES = Object.keys(STYLE_SPECS) as StyleType[];

// Any untrusted input (request body, legacy data) → a valid StyleType,
// defaulting to typography. Centralized so every caller agrees on the
// fallback instead of re-implementing this check.
export function resolveStyleType(v: unknown): StyleType {
  return VALID_STYLE_TYPES.includes(v as StyleType) ? (v as StyleType) : "typography";
}

// Unknown/legacy styleType → dual (matches historical default behavior before
// the style menu existed).
export function narratorModeForStyle(styleType?: string): NarratorMode {
  if (!styleType || !(styleType in STYLE_SPECS)) return "dual";
  return STYLE_SPECS[styleType as StyleType].narratorMode;
}

// The one invariant check reused everywhere narrator mode must match style:
// the dashboard's pre-render warning, and the server-side gates in
// confirm-style/render-video that actually enforce it (closing the MCP/curl
// bypass a client-only check can't).
export function assertNarratorModeMatches(
  styleType: StyleType,
  scenes: Array<{ speakerId?: string }>
): { ok: boolean; expected: NarratorMode; actual: NarratorMode } {
  const expected = narratorModeForStyle(styleType);
  const actual: NarratorMode = scenes.some((s) => s.speakerId === "host_B") ? "dual" : "single";
  return { ok: expected === actual, expected, actual };
}
