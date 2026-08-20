// Shared ElevenLabs prosody helpers — used by both the full voiceover pipeline (routes/voice.ts)
// and the single-scene timeline-patch re-synthesis (routes/render.ts) so delivery stays consistent
// between a full generate and a chat-patched scene.

// isEdgeScene: true for the hook (first) and CTA (last) scenes — the emotionally loaded beats
// a human VO director gives more inflection than the steady-state middle of the script.
export function buildVoiceSettings(framework?: string, speakerId?: string, isEdgeScene?: boolean): {
  stability: number; similarityBoost: number; style: number; useSpeakerBoost: boolean;
} {
  let stability: number, style: number;
  switch (framework) {
    case "Kallaway":      stability = 0.30; style = 0.60; break;
    case "Parveen Kumar": stability = 0.35; style = 0.55; break;
    case "AniThing":      stability = 0.40; style = 0.50; break;
    default:              stability = 0.45; style = 0.40; break;
  }

  if (speakerId === "host_B") {
    stability = Math.min(0.75, stability + 0.30);
    style = Math.max(0.15, style - 0.25);
  }

  if (isEdgeScene) {
    stability = Math.max(0.15, stability - 0.03);
    style = Math.min(0.95, style + 0.05);
  }

  return { stability, similarityBoost: 0.85, style, useSpeakerBoost: true };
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
