import { z } from "zod";

// ─────────────────────────────────────────────────────────────────────────────
// Transcript model + semantic timecode resolution.
//
// This is the piece that makes agent-driven editing feel like editing rather
// than like operating a worse GUI. Without a transcript, an agent can only be
// told "insert at 42.0s" — a number it has no way to arrive at on its own. With
// one, "put the explainer right after he mentions the pricing change" resolves
// to a timecode by itself, and cut points can snap to where a sentence actually
// ends instead of slicing a word in half.
//
// Pure: no network, no ffmpeg. Everything here is testable on fixtures.
// ─────────────────────────────────────────────────────────────────────────────

export const TranscriptWordSchema = z.object({
  text: z.string(),
  start: z.number(),
  end: z.number(),
  /** Diarization label, when the provider supplies one. */
  speaker: z.string().optional(),
});
export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSchema = z.object({
  text: z.string(),
  words: z.array(TranscriptWordSchema),
  language: z.string().optional(),
  durationSeconds: z.number().default(0),
});
export type Transcript = z.infer<typeof TranscriptSchema>;

/**
 * Strips punctuation and case so "pricing," matches "Pricing".
 *
 * Unicode-aware on purpose. An [^a-z0-9] filter deletes every non-Latin script
 * outright — Devanagari, Arabic, CJK all normalise to the empty string, so
 * every phrase lookup silently finds nothing. That is not a rare edge case:
 * it broke Hindi content completely while reporting no error at all.
 */
function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Normalizes an ElevenLabs Scribe response. Scribe emits both word and spacing
 * entries; spacing carries no meaning for timecode lookup, so it is dropped.
 */
export function normalizeElevenLabsTranscript(raw: unknown): Transcript {
  const r = (raw ?? {}) as {
    text?: string;
    language_code?: string;
    languageCode?: string;
    words?: Array<{
      text?: string;
      start?: number;
      end?: number;
      type?: string;
      speaker_id?: string;
      speakerId?: string;
    }>;
  };

  const words: TranscriptWord[] = (r.words ?? [])
    .filter((w) => (w.type ?? "word") === "word" && (w.text ?? "").trim().length > 0)
    .map((w) => ({
      text: String(w.text).trim(),
      start: Number(w.start ?? 0),
      end: Number(w.end ?? 0),
      ...(w.speaker_id ?? w.speakerId ? { speaker: String(w.speaker_id ?? w.speakerId) } : {}),
    }));

  return {
    text: r.text ?? words.map((w) => w.text).join(" "),
    words,
    language: r.language_code ?? r.languageCode,
    durationSeconds: words.length ? words[words.length - 1].end : 0,
  };
}

/**
 * Normalizes an xAI /v1/stt response.
 *
 * Its shape is markedly simpler than ElevenLabs': words arrive already
 * segmented with start/end times, rather than as per-character alignment that
 * has to be stitched back into words. Verified against the live API.
 */
export function normalizeXaiTranscript(raw: unknown): Transcript {
  const r = (raw ?? {}) as {
    text?: string;
    language?: string;
    duration?: number;
    words?: Array<{ text?: string; start?: number; end?: number; speaker?: string; speaker_id?: string }>;
  };

  const words: TranscriptWord[] = (r.words ?? [])
    .filter((w) => (w.text ?? "").trim().length > 0)
    .map((w) => ({
      text: String(w.text).trim(),
      start: Number(w.start ?? 0),
      end: Number(w.end ?? 0),
      // Diarization labels were absent on single-speaker audio; read them
      // defensively so multi-speaker output is not silently discarded.
      ...(w.speaker ?? w.speaker_id ? { speaker: String(w.speaker ?? w.speaker_id) } : {}),
    }));

  // The reported `duration` is NOT trustworthy: on a 341s file the API returned
  // 521.1s, while the word timings themselves were accurate (last word ended at
  // 338.3s). Believing it would let moment extraction clamp clips to a media end
  // that does not exist and emit a cut running past the end of the video.
  //
  // The words are the authority — and this also matches how the ElevenLabs
  // normalizer already behaves, so both providers report the same thing: the
  // span the transcript actually covers. A caller needing true media length
  // should probe the file.
  const lastWordEnd = words.length ? words[words.length - 1].end : 0;
  const reported = Number(r.duration ?? 0);
  const implausible = reported > lastWordEnd * 1.25 + 30;

  return {
    text: r.text ?? words.map((w) => w.text).join(" "),
    words,
    language: r.language || undefined,
    durationSeconds: words.length
      ? (implausible ? lastWordEnd : Math.max(lastWordEnd, reported))
      : reported,
  };
}

export interface PhraseMatch {
  startWordIndex: number;
  endWordIndex: number;
  start: number;
  end: number;
  text: string;
}

/**
 * Finds a spoken phrase. Matching is on normalized tokens, so casing,
 * punctuation and the transcriber's comma placement do not defeat a lookup.
 * Returns the FIRST match; `fromSeconds` narrows the search for "the second
 * time he says it".
 */
export function findPhrase(
  transcript: Transcript,
  phrase: string,
  fromSeconds = 0
): PhraseMatch | null {
  const needle = phrase.split(/\s+/).map(normalizeToken).filter(Boolean);
  if (needle.length === 0) return null;

  const words = transcript.words;
  for (let i = 0; i < words.length; i++) {
    if (words[i].start < fromSeconds) continue;
    let k = 0;
    let j = i;
    while (j < words.length && k < needle.length) {
      const tok = normalizeToken(words[j].text);
      // Skip transcript tokens that normalize to nothing (stray punctuation).
      if (!tok) { j++; continue; }
      if (tok !== needle[k]) break;
      j++; k++;
    }
    if (k === needle.length) {
      return {
        startWordIndex: i,
        endWordIndex: j - 1,
        start: words[i].start,
        end: words[j - 1].end,
        text: words.slice(i, j).map((w) => w.text).join(" "),
      };
    }
  }
  return null;
}

/**
 * Sentence-ish boundaries: the time just after terminal punctuation, plus any
 * pause longer than `pauseSeconds`. These are the only places a cut can land
 * without sounding clipped, so both moment extraction and insert-point snapping
 * work off this list.
 */
export function sentenceBoundaries(transcript: Transcript, pauseSeconds = 0.35): number[] {
  const out: number[] = [];
  const words = transcript.words;
  for (let i = 0; i < words.length; i++) {
    const isTerminal = /[.!?]["')\]]?$/.test(words[i].text);
    const next = words[i + 1];
    const gap = next ? next.start - words[i].end : Infinity;
    if (isTerminal || gap >= pauseSeconds) {
      // Land in the gap rather than hard on the word end, so the tail of the
      // last syllable survives the cut.
      const t = next ? Math.min(words[i].end + gap / 2, next.start) : words[i].end;
      out.push(Number(t.toFixed(3)));
    }
  }
  return out;
}

/** Nearest boundary to `t`, or `t` itself when none is within `maxDrift`. */
export function snapToBoundary(boundaries: number[], t: number, maxDrift = 1.0): number {
  let best = t;
  let bestDist = Infinity;
  for (const b of boundaries) {
    const d = Math.abs(b - t);
    if (d < bestDist) { bestDist = d; best = b; }
  }
  return bestDist <= maxDrift ? best : t;
}

/** Gaps in speech — natural places to insert without talking over anyone. */
export function findSilences(
  transcript: Transcript,
  minSeconds = 0.5
): Array<{ start: number; end: number; duration: number }> {
  const out: Array<{ start: number; end: number; duration: number }> = [];
  const words = transcript.words;
  for (let i = 0; i < words.length - 1; i++) {
    const gap = words[i + 1].start - words[i].end;
    if (gap >= minSeconds) {
      out.push({
        start: Number(words[i].end.toFixed(3)),
        end: Number(words[i + 1].start.toFixed(3)),
        duration: Number(gap.toFixed(3)),
      });
    }
  }
  return out;
}

export const TimecodeSpecSchema = z.object({
  /** Land immediately AFTER this phrase finishes. */
  after: z.string().optional(),
  /** Land immediately BEFORE this phrase begins. */
  before: z.string().optional(),
  /** Explicit seconds; used when no phrase is given, or as a search origin. */
  at: z.number().optional(),
  /** Snap the result to the nearest sentence boundary. */
  snap: z.boolean().default(true),
});
export type TimecodeSpec = z.infer<typeof TimecodeSpecSchema>;

export interface ResolvedTimecode {
  seconds: number;
  /** How it was derived — worth surfacing so a human can sanity-check an agent. */
  basis: "after-phrase" | "before-phrase" | "explicit";
  matchedText?: string;
}

/**
 * Turns "after he mentions pricing" into a number. Throws when the phrase is
 * not in the transcript rather than silently falling back to a timecode the
 * caller did not ask for — a wrong cut point is worse than a rejected edit.
 */
export function resolveTimecode(transcript: Transcript, spec: TimecodeSpec): ResolvedTimecode {
  const boundaries = spec.snap ? sentenceBoundaries(transcript) : [];
  const finish = (seconds: number, basis: ResolvedTimecode["basis"], matchedText?: string): ResolvedTimecode => ({
    seconds: Number((spec.snap ? snapToBoundary(boundaries, seconds) : seconds).toFixed(3)),
    basis,
    ...(matchedText ? { matchedText } : {}),
  });

  if (spec.after) {
    const m = findPhrase(transcript, spec.after, spec.at ?? 0);
    if (!m) throw new Error(`phrase not found in transcript: "${spec.after}"`);
    return finish(m.end, "after-phrase", m.text);
  }
  if (spec.before) {
    const m = findPhrase(transcript, spec.before, spec.at ?? 0);
    if (!m) throw new Error(`phrase not found in transcript: "${spec.before}"`);
    return finish(m.start, "before-phrase", m.text);
  }
  if (spec.at !== undefined) return finish(spec.at, "explicit");
  throw new Error("timecode spec needs one of: after, before, at");
}

/** Contiguous same-speaker stretches — the raw material for a selects pass. */
export function speakerTurns(
  transcript: Transcript
): Array<{ speaker: string; start: number; end: number; text: string }> {
  const turns: Array<{ speaker: string; start: number; end: number; text: string }> = [];
  for (const w of transcript.words) {
    const speaker = w.speaker ?? "unknown";
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) {
      last.end = w.end;
      last.text += ` ${w.text}`;
    } else {
      turns.push({ speaker, start: w.start, end: w.end, text: w.text });
    }
  }
  return turns;
}
