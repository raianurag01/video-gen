// What a video's background score should sound like, from what the video is
// ABOUT and how long it runs, not from how it is drawn. A whiteboard video on
// the fall of Rome and one on interest rates need different music; the style
// they are rendered in says nothing about that.
//
// Deterministic, so the brief has a sensible answer even when the model call
// that refines it fails, and that answer still differs by topic.

import type { Destination } from "./destinationSpec";

export type VideoFormat = "long" | "short";

interface InfoTypeMusic {
  id: string;
  match: RegExp;
  tone: string;
  genre: string;
}

// Ordered only for ties; the type with the most hits wins.
const INFO_TYPES: InfoTypeMusic[] = [
  {
    id: "history",
    match: /\b(history|historical|ancient|medieval|empire|dynasty|century|centuries|war|revolution|kingdom)\b/gi,
    tone: "reflective and slightly nostalgic",
    genre: "warm orchestral strings with a light piano line",
  },
  {
    id: "science",
    match: /\b(science|physics|chemistry|biology|atom|atoms|molecule|molecules|planet|space|temperature|boil|boils|energy|climate|experiment)\b/gi,
    tone: "curious and quietly full of wonder",
    genre: "airy ambient electronica with soft plucked synths",
  },
  {
    id: "finance",
    match: /\b(money|price|prices|pricing|market|markets|stock|stocks|invest|investing|inflation|interest|economy|bank|banks|tax|revenue|profit)\b/gi,
    tone: "confident and measured",
    genre: "minimal modern electronic with a steady, understated pulse",
  },
  {
    id: "technology",
    match: /\b(ai|software|app|apps|code|coding|computer|computers|chip|chips|internet|data|algorithm|algorithms|robot|robots)\b/gi,
    tone: "forward-looking and precise",
    genre: "clean synth arpeggios over soft pads",
  },
  {
    id: "health",
    match: /\b(health|medical|medicine|disease|sleep|diet|nutrition|brain|heart|exercise|mental|doctor|doctors)\b/gi,
    tone: "calm and reassuring",
    genre: "gentle acoustic guitar with soft piano",
  },
  {
    id: "civic",
    match: /\b(election|elections|policy|policies|law|laws|court|courts|government|crisis|conflict|rights)\b/gi,
    tone: "serious, with restrained urgency",
    genre: "low sustained strings and muted percussion",
  },
];

const GENERAL: InfoTypeMusic = {
  id: "general",
  match: /$^/g,
  tone: "warm and engaged",
  genre: "light contemporary instrumental with piano and soft percussion",
};

const PACING: Record<VideoFormat, string> = {
  short:
    "Under 90 seconds: in from the first beat with no intro, a clear pulse around 110-125 BPM, and a shape that still works if it is cut anywhere.",
  long:
    "A 5-15 minute explainer: patient and unobtrusive, around 80-100 BPM, developing slowly, with no busy hook that tires the ear on repeat and gentle lifts at section changes.",
};

/** Which information type the topic and narration belong to. Topic words count triple. */
export function infoTypeOf(topic: string, narration: string): string {
  const hits = (t: InfoTypeMusic, text: string) => text.match(t.match)?.length ?? 0;
  let best = GENERAL;
  let bestScore = 0;
  for (const t of INFO_TYPES) {
    const score = hits(t, topic) * 3 + hits(t, narration);
    if (score > bestScore) { best = t; bestScore = score; }
  }
  return best.id;
}

/**
 * Long or short: the destination when it says, else the running time. Over
 * three minutes is long-form whatever it was meant to be.
 */
export function videoFormatOf(durationSeconds: number, destination?: Destination | null): VideoFormat {
  if (destination === "youtube_long") return "long";
  if (destination) return "short";
  return durationSeconds > 180 ? "long" : "short";
}

export function formatLabel(format: VideoFormat): string {
  return format === "long" ? "long-form (5-15 minute)" : "short-form (under 90 second)";
}

/** The score brief: tone and genre from the information type, pacing from the format. */
export function musicBriefFor(topic: string, narration: string, format: VideoFormat): string {
  const id = infoTypeOf(topic, narration);
  const t = INFO_TYPES.find((x) => x.id === id) ?? GENERAL;
  return `${t.tone[0].toUpperCase()}${t.tone.slice(1)} ${t.genre}. ${PACING[format]} Purely instrumental, no vocals, leaving room for a spoken narration on top.`;
}
