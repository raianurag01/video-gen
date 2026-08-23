import type { Op } from "./timeline";

// Looking at the render.
//
// Every agent in this pipeline has so far emitted a plan and never seen the
// result. The stock ranker judged photographs from uploader-written alt text,
// the shot matcher from luma and chroma statistics, the planner from pixel
// dimensions. None of them ever looked at a frame — which is how a Pikachu
// figure behind a cage passed as a gaming-cafe storefront, with every number in
// the system reporting success.
//
// This module is the decision half of the fix: what is worth reporting, how bad
// it is, and which findings a machine may act on unattended. The looking itself
// is agents/videoCritic.ts. Split so the judgement is testable without a vision
// call, and so a change to the rules cannot be hidden inside a prompt.

/**
 * Things a model can actually check by looking, each with a defined repair.
 *
 * Deliberately not "is this good". A critic asked for an opinion returns an
 * opinion, and there is nothing to do with it. Every kind below is a yes/no
 * question about the pixels with a known consequence.
 */
export type FindingKind =
  /** The picture does not depict what the scene is about. The Pikachu case. */
  | "wrong_subject"
  /** A person or main object is cut off by the frame edge. */
  | "subject_cropped"
  /** Visibly soft or upscaled — the source could not carry the frame. */
  | "low_resolution"
  /** A watermark, caption or logo baked into the image. */
  | "unwanted_text"
  /** Reads as a different film from the shots around it. */
  | "tonal_mismatch";

export type Severity = "blocking" | "notable" | "cosmetic";

export interface Finding {
  kind: FindingKind;
  /** Segment this concerns, when the critic could attribute it. */
  segmentId?: string;
  /** Time in the render where it was seen. */
  atSeconds: number;
  /** The model's own confidence, 0-1. */
  confidence: number;
  /** What it saw, in one sentence, safe to show a user. */
  observation: string;
}

/**
 * How bad each kind is, independent of confidence.
 *
 * A wrong picture is blocking because no amount of polish rescues it — the
 * video is about something else. A tonal mismatch is cosmetic because the
 * footage is right and only the grade is off, and the grade pass may already
 * have done what it can.
 */
export const SEVERITY: Record<FindingKind, Severity> = {
  wrong_subject: "blocking",
  unwanted_text: "blocking",
  subject_cropped: "notable",
  low_resolution: "notable",
  tonal_mismatch: "cosmetic",
};

/**
 * Confidence below which a finding is discarded entirely.
 *
 * A vision model asked to find problems will find problems. Without a floor the
 * critic reports something on every shot, which trains the user to ignore it —
 * and an ignored critic is worse than none, because it costs money per run.
 */
export const CONFIDENCE_FLOOR = 0.6;

/** Higher still to ACT unattended, because a repair costs money and can be wrong. */
export const AUTO_REPAIR_CONFIDENCE = 0.8;

export interface CritiqueResult {
  findings: Finding[];
  /** Findings suppressed by the floor — reported as a count, not hidden. */
  discardedLowConfidence: number;
  verdict: "clean" | "needs_attention" | "blocked";
}

export function assess(raw: Finding[]): CritiqueResult {
  const kept = raw.filter((f) => f.confidence >= CONFIDENCE_FLOOR);
  const discardedLowConfidence = raw.length - kept.length;

  // Most severe first, then most confident — the order a person reads in.
  const rank: Record<Severity, number> = { blocking: 0, notable: 1, cosmetic: 2 };
  kept.sort(
    (a, b) => rank[SEVERITY[a.kind]] - rank[SEVERITY[b.kind]] || b.confidence - a.confidence
  );

  const verdict = kept.some((f) => SEVERITY[f.kind] === "blocking")
    ? "blocked"
    : kept.length > 0
    ? "needs_attention"
    : "clean";

  return { findings: kept, discardedLowConfidence, verdict };
}

export interface RepairAction {
  segmentId: string;
  kind: FindingKind;
  /** What to do. `resource` re-sources the picture; the rest are timeline ops. */
  action: "resource" | "ops";
  ops?: Op[];
  reason: string;
}

/**
 * Repairs safe to attempt without a human.
 *
 * Only `wrong_subject` qualifies, and only at high confidence. That narrowness
 * is the point:
 *
 *   - A wrong picture has an unambiguous fix — fetch a different one, excluding
 *     the one that failed. Worst case the replacement is also wrong and the next
 *     pass says so.
 *   - `unwanted_text` is blocking but NOT auto-repairable: the same search will
 *     keep returning watermarked stock from the same contributor, so retrying
 *     burns money to arrive back where it started. It needs a person.
 *   - `subject_cropped` and `low_resolution` are properties of the source, not
 *     mistakes in the edit. The planner already refuses to move an image it
 *     cannot move; overriding that from a critique would undo a correct
 *     decision.
 *   - `tonal_mismatch` is what the shot matcher exists for, and it is bounded on
 *     purpose. Letting a critic push past those bounds reintroduces exactly the
 *     grey skin the bounds prevent.
 */
export function planRepairs(findings: Finding[]): RepairAction[] {
  return findings
    .filter(
      (f) =>
        f.kind === "wrong_subject" &&
        f.segmentId !== undefined &&
        f.confidence >= AUTO_REPAIR_CONFIDENCE
    )
    .map((f) => ({
      segmentId: f.segmentId!,
      kind: f.kind,
      action: "resource" as const,
      reason: f.observation,
    }));
}

/** One-line summary for a log or a dashboard. */
export function summarise(result: CritiqueResult): string {
  if (result.verdict === "clean") {
    return result.discardedLowConfidence > 0
      ? `Looks right (${result.discardedLowConfidence} low-confidence note(s) discarded)`
      : "Looks right";
  }
  const counts = new Map<Severity, number>();
  for (const f of result.findings) {
    const s = SEVERITY[f.kind];
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return [...counts.entries()].map(([s, n]) => `${n} ${s}`).join(", ");
}
