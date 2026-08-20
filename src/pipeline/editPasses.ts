import {
  EPS,
  segmentDuration,
  timelineDuration,
  type Op,
  type Segment,
  type SourceSegment,
  type Timeline,
} from "./timeline";
import { findSilences, type Transcript } from "./transcript";
import { getPlatformSpec, type Platform } from "./platformSpec";

// ─────────────────────────────────────────────────────────────────────────────
// Edit passes — the deterministic half of the editing agents.
//
// Each pass ANALYSES and PLANS; none of them apply anything. They return ops,
// which go through applyOps' validation like any other edit. That split is
// deliberate: it keeps every pass unit-testable without a renderer, and it means
// an agent proposing a change and a human proposing one travel the same path.
// ─────────────────────────────────────────────────────────────────────────────

export interface TimeRange {
  start: number;
  end: number;
  /** Why this range was flagged — surfaced to a human reviewing the cut. */
  label?: string;
}

/**
 * Removes ranges (in SOURCE time) from a source segment.
 *
 * Expressed as split + delete rather than as a new primitive, so the result
 * goes through exactly the same validation as a hand edit. Ranges are processed
 * back-to-front: cutting from the end first means earlier offsets stay valid,
 * which avoids the classic off-by-N of shifting indices under yourself.
 */
export function planRangeRemoval(
  timeline: Timeline,
  segmentId: string,
  ranges: TimeRange[]
): Op[] {
  const seg = timeline.segments.find((s) => s.id === segmentId);
  if (!seg) throw new Error(`planRangeRemoval: no segment '${segmentId}'`);
  if (seg.kind !== "source") throw new Error("planRangeRemoval: only source segments carry source time");
  const src = seg as SourceSegment;

  // Clip to what this segment actually covers, drop empties, merge touching.
  const clipped = ranges
    .map((r) => ({
      start: Math.max(r.start, src.inPoint),
      end: Math.min(r.end, src.outPoint),
      label: r.label,
    }))
    .filter((r) => r.end - r.start > EPS)
    .sort((a, b) => a.start - b.start);

  const merged: TimeRange[] = [];
  for (const r of clipped) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + EPS) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }

  const ops: Op[] = [];
  let counter = 0;
  // Back to front, so each cut's offsets stay valid against a head the earlier
  // ops have not yet touched. `headTarget` follows the surviving head segment:
  // a split RENAMES what it cuts, so a later op cannot keep referring to the
  // original id.
  let headTarget = segmentId;
  for (let i = merged.length - 1; i >= 0; i--) {
    const r = merged[i];
    const tag = `${segmentId}_${counter++}`;
    const headId = `${tag}h`;
    const midId = `${tag}m`;
    const tailId = `${tag}t`;

    const touchesEnd = r.end >= src.outPoint - EPS;
    const touchesStart = r.start <= src.inPoint + EPS;

    if (touchesStart && touchesEnd) {
      ops.push({ op: "delete", segmentId: headTarget });
      break;
    }
    if (touchesEnd) {
      ops.push({ op: "split", segmentId: headTarget, at: r.start - src.inPoint, leftId: headId, rightId: midId });
      ops.push({ op: "delete", segmentId: midId });
      headTarget = headId;
      continue;
    }
    if (touchesStart) {
      ops.push({ op: "split", segmentId: headTarget, at: r.end - src.inPoint, leftId: midId, rightId: tailId });
      ops.push({ op: "delete", segmentId: midId });
      headTarget = tailId;
      continue;
    }
    // Interior: cut the tail off first, so the head keeps the original offsets.
    ops.push({ op: "split", segmentId: headTarget, at: r.end - src.inPoint, leftId: headId, rightId: tailId });
    ops.push({ op: "split", segmentId: headId, at: r.start - src.inPoint, leftId: `${tag}a`, rightId: midId });
    ops.push({ op: "delete", segmentId: midId });
    headTarget = `${tag}a`;
  }

  return ops;
}

// ── Paper cut: filler and dead air ──────────────────────────────────────────

/**
 * Disfluencies worth cutting. Deliberately conservative — "like" and "so" are
 * load-bearing in ordinary speech, and a pass that strips them makes people
 * sound clipped and robotic rather than tight.
 */
export const FILLER_WORDS = new Set([
  "um", "uh", "erm", "ah", "eh", "hmm", "mm", "uhh", "umm", "er",
]);

export interface FillerOptions {
  /** Pauses at least this long are dead air. */
  maxPauseSeconds?: number;
  /** Leave this much breathing room when cutting a pause. */
  pausePaddingSeconds?: number;
  removeFillerWords?: boolean;
  removeLongPauses?: boolean;
}

/**
 * Finds what a paper-cut pass would remove. Returns ranges in source time so
 * the caller decides whether to act — the point is that a human or an agent can
 * review the cut list before anything is applied.
 */
export function detectFiller(transcript: Transcript, opts: FillerOptions = {}): TimeRange[] {
  const {
    maxPauseSeconds = 1.0,
    pausePaddingSeconds = 0.25,
    removeFillerWords = true,
    removeLongPauses = true,
  } = opts;

  const out: TimeRange[] = [];

  if (removeFillerWords) {
    for (const w of transcript.words) {
      const bare = w.text.toLowerCase().replace(/[^a-z]/g, "");
      if (FILLER_WORDS.has(bare)) {
        out.push({ start: w.start, end: w.end, label: `filler "${w.text}"` });
      }
    }
  }

  if (removeLongPauses) {
    for (const s of findSilences(transcript, maxPauseSeconds)) {
      // Keep padding on both sides: cutting a pause to zero splices words
      // together with no breath at all, which sounds worse than the pause did.
      const start = s.start + pausePaddingSeconds;
      const end = s.end - pausePaddingSeconds;
      if (end - start > EPS) {
        out.push({ start, end, label: `${s.duration.toFixed(1)}s pause` });
      }
    }
  }

  return out.sort((a, b) => a.start - b.start);
}

export interface FillerReport {
  ranges: TimeRange[];
  removedSeconds: number;
  fillerWordCount: number;
  pauseCount: number;
}

export function summarizeFiller(ranges: TimeRange[]): FillerReport {
  return {
    ranges,
    removedSeconds: Number(ranges.reduce((sum, r) => sum + (r.end - r.start), 0).toFixed(3)),
    fillerWordCount: ranges.filter((r) => r.label?.startsWith("filler")).length,
    pauseCount: ranges.filter((r) => r.label?.includes("pause")).length,
  };
}

// ── Rhythm: pacing and pattern interrupts ───────────────────────────────────

export interface RhythmFinding {
  kind: "dead_zone" | "weak_hook" | "over_duration" | "under_duration";
  severity: "warn" | "error";
  message: string;
  atSeconds?: number;
  durationSeconds?: number;
}

export interface RhythmOptions {
  platform?: Platform;
  /** Longest stretch allowed without a visual change. */
  maxStillSeconds?: number;
  /** Window in which the hook must land. */
  hookWindowSeconds?: number;
  /** Visual events required inside the hook window. */
  minHookEvents?: number;
}

/**
 * Scores a timeline's pacing. Every check is numeric and derived from the
 * document, which is what lets a rhythm agent verify its own work instead of
 * asserting it improved something.
 *
 * Cadence target comes from short-form retention research: a meaningful visual
 * shift roughly every 2-3 seconds, with the scroll-or-stay decision landing
 * around 3 seconds.
 */
export function analyzeRhythm(timeline: Timeline, opts: RhythmOptions = {}): RhythmFinding[] {
  const spec = getPlatformSpec(opts.platform ?? "general");
  const maxStill = opts.maxStillSeconds ?? 3.0;
  const hookWindow = opts.hookWindowSeconds ?? 3.0;
  const minHookEvents = opts.minHookEvents ?? 2;

  const findings: RhythmFinding[] = [];

  // A "visual event" is a segment boundary or an effect — anything that changes
  // what is on screen.
  const events: number[] = [];
  let cursor = 0;
  for (const seg of timeline.segments) {
    events.push(cursor);
    for (const eff of timeline.effects.filter((e) => e.target === seg.id)) {
      events.push(cursor + eff.at);
    }
    cursor += segmentDuration(seg);
  }
  const total = cursor;
  events.push(total);
  events.sort((a, b) => a - b);

  for (let i = 1; i < events.length; i++) {
    const gap = events[i] - events[i - 1];
    if (gap > maxStill) {
      findings.push({
        kind: "dead_zone",
        severity: gap > maxStill * 2 ? "error" : "warn",
        message: `${gap.toFixed(1)}s with no visual change — target is a shift every ${maxStill}s`,
        atSeconds: Number(events[i - 1].toFixed(3)),
        durationSeconds: Number(gap.toFixed(3)),
      });
    }
  }

  const hookEvents = events.filter((t) => t < hookWindow).length;
  if (hookEvents < minHookEvents) {
    findings.push({
      kind: "weak_hook",
      severity: "error",
      message: `only ${hookEvents} visual event(s) in the first ${hookWindow}s — the scroll-or-stay decision lands here`,
      atSeconds: 0,
    });
  }

  const [minDur, maxDur] = spec.targetDurationRange;
  if (total > maxDur) {
    findings.push({
      kind: "over_duration",
      severity: "warn",
      message: `${total.toFixed(1)}s exceeds the ${spec.id} band of ${minDur}-${maxDur}s`,
      durationSeconds: Number(total.toFixed(3)),
    });
  } else if (total > 0 && total < minDur) {
    findings.push({
      kind: "under_duration",
      severity: "warn",
      message: `${total.toFixed(1)}s is under the ${spec.id} band of ${minDur}-${maxDur}s`,
      durationSeconds: Number(total.toFixed(3)),
    });
  }

  return findings;
}

/**
 * Proposes fixes for the dead zones rhythm analysis found: a punch-in at the
 * midpoint of each stalled stretch.
 *
 * Only dead zones are auto-fixable. A weak hook or a wrong total duration is a
 * content problem — inserting an effect would paper over it, and a pass that
 * silently hides a real problem is worse than one that reports it.
 */
export function planRhythmFixes(
  timeline: Timeline,
  findings: RhythmFinding[],
  opts: { effectType?: string; maxStillSeconds?: number } = {}
): Op[] {
  const effectType = opts.effectType ?? "zoom_punch";
  const maxStill = opts.maxStillSeconds ?? 3.0;
  const ops: Op[] = [];

  for (const f of findings) {
    if (f.kind !== "dead_zone" || f.atSeconds === undefined) continue;
    const gap = f.durationSeconds ?? 0;

    // A single punch-in at the midpoint of a long gap just yields two shorter
    // gaps that are still over the threshold. Insert enough evenly-spaced
    // events that EVERY resulting sub-gap clears it.
    const needed = Math.max(1, Math.ceil(gap / maxStill) - 1);
    const spacing = gap / (needed + 1);

    for (let n = 1; n <= needed; n++) {
      const at = f.atSeconds + spacing * n;
      let cursor = 0;
      for (const seg of timeline.segments) {
        const dur = segmentDuration(seg);
        if (at >= cursor && at < cursor + dur) {
          ops.push({
            op: "addEffect",
            effect: {
              target: seg.id,
              type: effectType,
              at: Number((at - cursor).toFixed(3)),
              duration: 0.4,
            },
          });
          break;
        }
        cursor += dur;
      }
    }
  }
  return ops;
}

/** Timeline-shaped summary for an agent or a dashboard. */
export function describeTimeline(timeline: Timeline): {
  durationSeconds: number;
  segmentCount: number;
  effectCount: number;
  sourceSegments: number;
  generatedSegments: number;
} {
  const kindCount = (k: Segment["kind"]) => timeline.segments.filter((s) => s.kind === k).length;
  return {
    durationSeconds: Number(timelineDuration(timeline).toFixed(3)),
    segmentCount: timeline.segments.length,
    effectCount: timeline.effects.length,
    sourceSegments: kindCount("source"),
    generatedSegments: kindCount("generated"),
  };
}
