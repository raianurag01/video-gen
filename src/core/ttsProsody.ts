// Shared ElevenLabs prosody helpers — used by both the full voiceover pipeline (routes/voice.ts)
// and the single-scene timeline-patch re-synthesis (routes/render.ts) so delivery stays consistent
// between a full generate and a chat-patched scene.

// ─────────────────────────────────────────────────────────────────────────────
// Delivery profiles.
//
// These settings used to be picked per framework with no stated target, and
// every one of them landed in the same place: stability 0.30-0.45 with style
// 0.40-0.60. That is an EXPRESSIVE configuration — high style amplifies a
// voice's exaggerated traits and low stability lets pitch wander between
// generations. It is the right setting for a warm, melodic read and the wrong
// one for an objective, authoritative one, and nothing in the code said which
// we were aiming for.
//
// It is also upstream of everything. No amount of EQ or compression downstream
// repairs a performance that was synthesised over-emoted and unstable — you
// only end up evening out a read that was wrong when it was made.
//
// Measured on the stock voice at the old default (stability 0.45 / style 0.40)
// versus an objective setting (0.78 / 0.0), same sentence:
//
//     loudness range (LRA)   2.20 LU  ->  1.40 LU
//     3-4 kHz energy        -48.9 dB  -> -50.1 dB
//
// The objective setting is measurably flatter and slightly darker, which is
// what "authoritative" sounds like. Worth noting for the EQ stage that follows:
// it makes the presence trough about 1.2 dB deeper, so it needs MORE presence
// lift downstream, not less.
// ─────────────────────────────────────────────────────────────────────────────

export type DeliveryProfile = "objective" | "balanced" | "expressive";

export interface VoiceSettings {
  stability: number;
  similarityBoost: number;
  style: number;
  useSpeakerBoost: boolean;
}

/**
 * Named targets rather than per-framework magic numbers, so the archetype is a
 * decision someone can see and change in one place instead of an emergent
 * property of four switch cases.
 *
 *   objective  — documentary/video-essay read. Near-monotone, high authority,
 *                low pitch variance. style is 0: any style at all reintroduces
 *                the emotional spikes this profile exists to avoid.
 *   balanced   — default. Controlled, but not flat enough to read as robotic.
 *   expressive — warm and melodic, for content whose job is reassurance rather
 *                than authority. This is roughly where every framework sat
 *                before profiles existed.
 */
export const DELIVERY_PROFILES: Record<DeliveryProfile, VoiceSettings> = {
  objective:  { stability: 0.78, similarityBoost: 0.80, style: 0.00, useSpeakerBoost: true },
  balanced:   { stability: 0.60, similarityBoost: 0.82, style: 0.15, useSpeakerBoost: true },
  expressive: { stability: 0.40, similarityBoost: 0.85, style: 0.40, useSpeakerBoost: true },
};

/**
 * Which profile a framework reads in.
 *
 * `VOICE_DELIVERY_PROFILE` overrides all of them, which is the knob to turn
 * when A/B-ing the channel's voice without editing per-framework mappings.
 */
const FRAMEWORK_PROFILE: Record<string, DeliveryProfile> = {
  // Fast, punchy, hook-driven — the one format that earns a little lift. Still
  // a long way from the 0.60 style it used to run at.
  Kallaway: "balanced",
  // Explanatory and measured — the channel's baseline read.
  "Parveen Kumar": "objective",
  // Theatrical staging, but the drama is meant to come from the script's
  // structure and the avatar's gestures, not from a destabilised voice.
  AniThing: "balanced",
};

export function resolveDeliveryProfile(framework?: string): DeliveryProfile {
  const override = process.env.VOICE_DELIVERY_PROFILE as DeliveryProfile | undefined;
  if (override && override in DELIVERY_PROFILES) return override;
  // Objective is the channel's chosen voice: near-monotone, authoritative, low
  // pitch variance — the Ahoy/LEMMiNO archetype. Picked by listening to the two
  // probe renders side by side, not by defaulting.
  return (framework && FRAMEWORK_PROFILE[framework]) || "objective";
}

// isEdgeScene: true for the hook (first) and CTA (last) scenes — the emotionally loaded beats
// a human VO director gives more inflection than the steady-state middle of the script.
export function buildVoiceSettings(framework?: string, speakerId?: string, isEdgeScene?: boolean): VoiceSettings {
  const profile = resolveDeliveryProfile(framework);
  let { stability, similarityBoost, style, useSpeakerBoost } = DELIVERY_PROFILES[profile];

  // Two hosts, told apart without destabilising either.
  //
  // This was +0.30 stability and -0.25 style on host_B, which is an enormous
  // swing — enough to make the two hosts sound like different PRODUCTIONS
  // rather than two people in one studio. Broadcast practice separates voices
  // with complementary EQ and compressor timing downstream, not by giving one
  // speaker a different synthesis character. Kept small and deliberate.
  if (speakerId === "host_B") {
    stability = Math.min(0.90, stability + 0.08);
    style = Math.max(0, style - 0.05);
  }

  // A nudge, not a mode change. The old version moved stability by 0.03, which
  // is below the threshold where the API's behaviour visibly changes — it read
  // as intent without doing anything. This is still gentle but real, and it is
  // suppressed entirely on the objective profile, where an inflected hook would
  // break the one thing that profile is for.
  if (isEdgeScene && profile !== "objective") {
    stability = Math.max(0.15, stability - 0.10);
    style = Math.min(0.95, style + 0.10);
  }

  return {
    stability: Number(stability.toFixed(2)),
    similarityBoost,
    style: Number(style.toFixed(2)),
    useSpeakerBoost,
  };
}

// ElevenLabs v2 models read prosody cues from capitalization in the input text — this is the only
// lever available to make a script's per-scene "emphasis" word list actually audible, since the
// API takes no per-word SSML stress markup. Leaves the stored scene text untouched; only the string
// sent to TTS is marked up.
export function applyEmphasisMarkup(text: string, emphasis?: string[]): string {
  if (!emphasis || emphasis.length === 0) return text;
  let marked = text;
  for (const word of emphasis) {
    const clean = word.trim();
    if (!clean) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "i");
    marked = marked.replace(re, (match) => match.toUpperCase());
  }
  return marked;
}
