import { z } from "zod";
import {
  sentenceBoundaries,
  snapToBoundary,
  type Transcript,
} from "./transcript";
import { getPlatformSpec, type Platform } from "./platformSpec";

// ─────────────────────────────────────────────────────────────────────────────
// Moment extraction: one long recording -> several self-contained shorts.
//
// The judgement ("which passage is worth clipping") belongs to a model. Every
// mechanical constraint around it — where a cut may land, how long a clip may
// run, whether two candidates overlap — is deterministic and lives here, so a
// model that returns a slightly wrong timecode still cannot produce a clip that
// starts mid-word or runs 4 seconds long.
// ─────────────────────────────────────────────────────────────────────────────

export const MomentCandidateSchema = z.object({
  /** Short, human-facing label — becomes the clip's working title. */
  title: z.string(),
  /** Why this passage stands alone. Surfaced so a human can sanity-check the model. */
  reason: z.string().default(""),
  startSeconds: z.number(),
  endSeconds: z.number(),
  /** Model's own 0-1 confidence that this will hold attention. */
  score: z.number().min(0).max(1).default(0.5),
});
export type MomentCandidate = z.infer<typeof MomentCandidateSchema>;

export interface Moment extends MomentCandidate {
  durationSeconds: number;
  /** Transcript text the clip actually covers, after snapping. */
  text: string;
  /** Adjustments applied on the way through, for transparency. */
  adjustments: string[];
}

export interface RefineOptions {
  platform?: Platform;
  /** Overrides the platform's own band when supplied. */
  durationRange?: [number, number];
  /** Max drift allowed when snapping a cut to a sentence boundary. */
  snapDrift?: number;
  maxResults?: number;
}

/** Words spoken between two timecodes. */
export function textBetween(transcript: Transcript, start: number, end: number): string {
  return transcript.words
    .filter((w) => w.end > start && w.start < end)
    .map((w) => w.text)
    .join(" ");
}

/**
 * Two clips that mostly cover the same passage are the same clip. Keeps the
 * higher-scoring one. Overlap is measured against the SHORTER candidate, so a
 * long clip does not swallow a tight one it happens to contain.
 */
export function dropOverlapping(moments: Moment[], maxOverlapRatio = 0.5): Moment[] {
  const kept: Moment[] = [];
  for (const m of [...moments].sort((a, b) => b.score - a.score)) {
    const clashes = kept.some((k) => {
      const overlap = Math.min(k.endSeconds, m.endSeconds) - Math.max(k.startSeconds, m.startSeconds);
      if (overlap <= 0) return false;
      const shorter = Math.min(k.durationSeconds, m.durationSeconds);
      return shorter > 0 && overlap / shorter > maxOverlapRatio;
    });
    if (!clashes) kept.push(m);
  }
  return kept.sort((a, b) => a.startSeconds - b.startSeconds);
}

/**
 * Turns raw model output into clips that are actually cuttable: snapped to
 * sentence boundaries, clamped to the media, held inside the platform's
 * duration band, de-overlapped and re-ranked.
 *
 * A candidate that cannot be made to fit is DROPPED rather than stretched to
 * the nearest legal value — a 4-second "moment" padded out to 21 seconds is not
 * the moment the model found.
 */
export function refineMoments(
  transcript: Transcript,
  candidates: MomentCandidate[],
  opts: RefineOptions = {}
): Moment[] {
  const spec = getPlatformSpec(opts.platform ?? "general");
  const [minDur, maxDur] = opts.durationRange ?? spec.targetDurationRange;
  const boundaries = sentenceBoundaries(transcript);
  const mediaEnd = transcript.durationSeconds || (transcript.words.at(-1)?.end ?? 0);

  const refined: Moment[] = [];

  for (const c of candidates) {
    const adjustments: string[] = [];
    let start = Math.max(0, Math.min(c.startSeconds, mediaEnd));
    let end = Math.max(0, Math.min(c.endSeconds, mediaEnd));
    if (end <= start) continue;

    const snappedStart = snapToBoundary(boundaries, start, opts.snapDrift ?? 1.0);
    const snappedEnd = snapToBoundary(boundaries, end, opts.snapDrift ?? 1.0);
    if (snappedStart !== start) adjustments.push(`start snapped ${start.toFixed(2)}→${snappedStart.toFixed(2)}`);
    if (snappedEnd !== end) adjustments.push(`end snapped ${end.toFixed(2)}→${snappedEnd.toFixed(2)}`);
    start = snappedStart;
    end = snappedEnd;

    // Snapping can invert or collapse a short candidate.
    if (end - start < 0.5) continue;

    let duration = end - start;

    // Too long: trim from the END. The opening seconds are the hook, and a clip
    // that loses its hook is worthless even at a legal duration.
    if (duration > maxDur) {
      const trimmed = snapToBoundary(boundaries, start + maxDur, opts.snapDrift ?? 1.0);
      end = trimmed > start + minDur ? trimmed : start + maxDur;
      duration = end - start;
      adjustments.push(`trimmed to ${duration.toFixed(1)}s for ${spec.id}`);
    }

    if (duration < minDur) {
      adjustments.push(`dropped: ${duration.toFixed(1)}s is under the ${minDur}s floor`);
      continue;
    }

    refined.push({
      ...c,
      startSeconds: Number(start.toFixed(3)),
      endSeconds: Number(end.toFixed(3)),
      durationSeconds: Number(duration.toFixed(3)),
      text: textBetween(transcript, start, end),
      adjustments,
    });
  }

  const deduped = dropOverlapping(refined);
  return deduped
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.maxResults ?? 10)
    .sort((a, b) => a.startSeconds - b.startSeconds);
}

/**
 * Fallback when no model is available: window the transcript at sentence
 * boundaries into clips inside the duration band. No taste whatsoever — it
 * exists so the pipeline degrades to something usable rather than to nothing.
 */
export function windowCandidates(
  transcript: Transcript,
  opts: RefineOptions = {}
): MomentCandidate[] {
  const spec = getPlatformSpec(opts.platform ?? "general");
  const [minDur, maxDur] = opts.durationRange ?? spec.targetDurationRange;
  const target = (minDur + maxDur) / 2;
  const boundaries = sentenceBoundaries(transcript);
  const out: MomentCandidate[] = [];

  let cursor = 0;
  for (const b of boundaries) {
    if (b - cursor >= target) {
      out.push({
        title: `Segment at ${cursor.toFixed(0)}s`,
        reason: "mechanical window — no model ranking applied",
        startSeconds: cursor,
        endSeconds: b,
        score: 0.3,
      });
      cursor = b;
    }
  }
  return out;
}
