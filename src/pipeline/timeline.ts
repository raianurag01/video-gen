import { z } from "zod";
import { randomUUID } from "crypto";
import { validateEffect, EasingSchema, getEffectDef } from "./effects/registry";

// ─────────────────────────────────────────────────────────────────────────────
// The timeline document.
//
// Until now the timeline was implicit: `variant.scenes[]`, one rendered chunk
// per scene, concatenated in array order. That shape can only express "a list
// of things we generated ourselves, cut back to back". It cannot express a
// piece of footage we did NOT generate, an absolute position on a timeline, an
// effect, or an audio cut that lands somewhere other than the picture cut.
//
// This module is the explicit replacement. It is deliberately pure: no ffmpeg,
// no filesystem, no Playwright. Everything here is data in / data out, so the
// whole editing model can be unit-tested without rendering a single frame.
// ─────────────────────────────────────────────────────────────────────────────

/** Floating-point slop for timecode comparisons (1ms). */
export const EPS = 0.001;

// ── Segments ────────────────────────────────────────────────────────────────

const BaseSegment = z.object({
  id: z.string(),
  /**
   * Audio/video split, in seconds. 0 means the audio cut lands exactly on the
   * picture cut — which is what every machine-assembled edit does, and the
   * single biggest tell that a human did not cut it.
   *   negative -> this segment's audio starts EARLY (audio leads picture: J-cut)
   *   positive -> this segment's audio starts LATE  (picture leads audio: L-cut)
   * Nothing renders this yet; it exists now because retrofitting a split A/V
   * model into a welded one later is expensive.
   */
  audioOffset: z.number().default(0),
});

/** A slice of media we did not generate — an upload, a stock clip, a prior render. */
export const SourceSegmentSchema = BaseSegment.extend({
  kind: z.literal("source"),
  srcPath: z.string().min(1),
  inPoint: z.number().min(0),
  outPoint: z.number().min(0),
  /** Full duration of the underlying file, when known — bounds trim/split validation. */
  srcDuration: z.number().min(0).optional(),
});

/** A scene we render ourselves through a stage page. */
export const GeneratedSegmentSchema = BaseSegment.extend({
  kind: z.literal("generated"),
  sceneId: z.number(),
  stage: z.string().min(1),
  durationSeconds: z.number().min(0),
});

/**
 * A still. Neither of the other two kinds can hold one: `source` derives its
 * length from real media duration and `generated` is a stage scene. An image
 * has no intrinsic duration at all — how long it stays on screen is an
 * editorial decision, which is exactly why it needs its own kind rather than a
 * `source` segment with a fake `srcDuration`.
 */
export const ImageSegmentSchema = BaseSegment.extend({
  kind: z.literal("image"),
  srcPath: z.string().min(1),
  durationSeconds: z.number().min(0),
  /**
   * How the still fills a frame it does not match.
   *   cover    — fill and crop (loses edges)
   *   contain  — fit inside, pillar/letterbox with flat bars
   *   blur-pad — fit inside, fill the bars with a blurred copy of itself
   * blur-pad is the default for a reason: portrait photos on a landscape canvas
   * are the common case, and a crop that fills the frame decapitates people.
   */
  fit: z.enum(["cover", "contain", "blur-pad"]).default("blur-pad"),
  /** Pixel dimensions of the file, when probed. Bounds how far a push can go. */
  srcWidth: z.number().int().min(1).optional(),
  srcHeight: z.number().int().min(1).optional(),
  /**
   * Burned-in caption for this shot.
   *
   * On the segment rather than passed to the renderer, because it is content:
   * it changes what is on screen, so it must change the cache key. Word times
   * are relative to THIS SEGMENT, since a chunk is rendered before anything is
   * concatenated and absolute film time would put every caption on clip one.
   */
  /**
   * Narration for this shot.
   *
   * Without it an image chunk is rendered against a generated SILENT track, so
   * a photo story came out with no voice at all — the per-scene MP3s exist and
   * were simply never muxed in. Music was, which made the result sound
   * deliberate rather than broken.
   */
  audioPath: z.string().optional(),
  caption: z
    .object({
      text: z.string(),
      words: z
        .array(z.object({ text: z.string(), start: z.number(), end: z.number() }))
        .optional(),
    })
    .optional(),
});

export const SegmentSchema = z.discriminatedUnion("kind", [
  SourceSegmentSchema,
  GeneratedSegmentSchema,
  ImageSegmentSchema,
]);

// Insert accepts a segment whose id we will mint — a discriminated union has no
// .partial(), so the optional-id variants are built per-member and re-unioned.
export const SegmentInputSchema = z.discriminatedUnion("kind", [
  SourceSegmentSchema.partial({ id: true }),
  GeneratedSegmentSchema.partial({ id: true }),
  ImageSegmentSchema.partial({ id: true }),
]);

export type SourceSegment = z.infer<typeof SourceSegmentSchema>;
export type GeneratedSegment = z.infer<typeof GeneratedSegmentSchema>;
export type ImageSegment = z.infer<typeof ImageSegmentSchema>;
export type Segment = z.infer<typeof SegmentSchema>;

// ── Effects ─────────────────────────────────────────────────────────────────

/**
 * An effect is attached to a segment and positioned RELATIVE to that segment's
 * start, not to absolute timeline time. That way inserting or deleting anything
 * upstream cannot silently slide every effect out of place.
 */
export const EffectSchema = z.object({
  id: z.string(),
  target: z.string(),
  /**
   * Must be a type the registry knows. Structural validation stays here;
   * the per-type params check happens in applyOps, where the target segment's
   * kind is also known.
   */
  type: z.string().min(1),
  at: z.number().min(0).default(0),
  duration: z.number().min(0).optional(),
  /** Envelope shape across `duration`. Without it, effects pop in and out. */
  easing: EasingSchema.default("ease-out"),
  /** Stacking order for overlapping visuals; higher paints on top. */
  z: z.number().int().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type Effect = z.infer<typeof EffectSchema>;

// ── Timeline ────────────────────────────────────────────────────────────────

// ── Transitions ─────────────────────────────────────────────────────────────

/**
 * A blend across the boundary between two adjacent segments.
 *
 * Effects cannot express this. An effect targets ONE segment; a transition
 * belongs to the seam between two, and making it a property of either side
 * gets the arithmetic wrong the moment anything is reordered.
 *
 * Until now transitions existed only on the legacy scene path, derived from
 * `scene.visual.transition` and handed to the concat as a parallel array. Two
 * consequences the timeline no longer inherits: a timeline carrying both a
 * J-cut and a dissolve silently dropped the dissolve, and the rendered file
 * came out shorter than `timelineDuration()` claimed, because the concat
 * overlapped clips the model knew nothing about.
 */
export const TransitionTypeSchema = z.enum(["cut", "dissolve", "wipe", "fade_black"]);
export type TransitionType = z.infer<typeof TransitionTypeSchema>;

export const TransitionSchema = z.object({
  id: z.string(),
  /** Segment id on the outgoing side. */
  from: z.string(),
  /** Segment id on the incoming side. Must be the one immediately after `from`. */
  to: z.string(),
  type: TransitionTypeSchema,
  /**
   * Blend length in seconds. A transition CONSUMES this much of the timeline:
   * the two segments overlap for its duration, so the total shortens. That is
   * why it lives in the document rather than in the renderer — the arithmetic
   * has to be visible to everything that reasons about time.
   */
  duration: z.number().min(0).default(0.5),
});
export type Transition = z.infer<typeof TransitionSchema>;

/** A plain cut consumes no time, whatever duration it was given. */
export function transitionOverlap(t: Transition): number {
  return t.type === "cut" ? 0 : Math.max(0, t.duration);
}

export const TimelineSchema = z.object({
  version: z.literal(1).default(1),
  segments: z.array(SegmentSchema).default([]),
  effects: z.array(EffectSchema).default([]),
  transitions: z.array(TransitionSchema).default([]),
});
export type Timeline = z.infer<typeof TimelineSchema>;

export const EMPTY_TIMELINE: Timeline = { version: 1, segments: [], effects: [], transitions: [] };

// ── Derived geometry ────────────────────────────────────────────────────────

export function segmentDuration(seg: Segment): number {
  return seg.kind === "source"
    ? Math.max(0, seg.outPoint - seg.inPoint)
    : Math.max(0, seg.durationSeconds);
}

/**
 * Total runtime, with transition overlap subtracted.
 *
 * A crossfade plays both sides at once, so the finished file is shorter than
 * the sum of its segments by exactly the blend length. Measured on a real
 * three-image render before this existed: 6.02s of segments produced a 5.06s
 * file once two half-second dissolves were applied, and nothing in the model
 * accounted for the missing second.
 */
export function timelineDuration(tl: Timeline): number {
  const segs = rawSegmentDuration(tl);
  const overlap = (tl.transitions ?? []).reduce((sum, t) => sum + transitionOverlap(t), 0);
  return Math.max(0, segs - overlap);
}

/** Runtime ignoring transitions — the sum of the parts. */
export function rawSegmentDuration(tl: Timeline): number {
  return tl.segments.reduce((sum, s) => sum + segmentDuration(s), 0);
}

/** The transition on the seam entering `segmentId`, if any. */
export function transitionInto(tl: Timeline, segmentId: string): Transition | undefined {
  return (tl.transitions ?? []).find((t) => t.to === segmentId);
}

/** Absolute start time of a segment, or -1 when the id is not on the timeline. */
export function absoluteStartOf(tl: Timeline, segmentId: string): number {
  let cursor = 0;
  for (const s of tl.segments) {
    if (s.id === segmentId) return cursor;
    cursor += segmentDuration(s);
  }
  return -1;
}

/**
 * The segment playing at absolute time t. A time landing exactly on a boundary
 * resolves to the LATER segment (the frame at t=5.0 belongs to whatever starts
 * at 5.0), which matches how an NLE playhead behaves.
 */
export function findSegmentAt(
  tl: Timeline,
  t: number
): { segment: Segment; index: number; offsetInSegment: number } | null {
  if (t < -EPS) return null;
  let cursor = 0;
  for (let i = 0; i < tl.segments.length; i++) {
    const dur = segmentDuration(tl.segments[i]);
    if (t < cursor + dur - EPS) {
      return { segment: tl.segments[i], index: i, offsetInSegment: t - cursor };
    }
    cursor += dur;
  }
  return null;
}

// ── Operations ──────────────────────────────────────────────────────────────

// Ops rather than whole-document rewrites, for three reasons: they are small
// enough for a model to emit reliably, each one is independently validatable,
// and an op log gives undo/redo for free.

export const OpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("split"),
    segmentId: z.string(),
    at: z.number(),
    // Optional explicit ids for the two halves. Without these a split mints
    // UUIDs, which makes a multi-step plan impossible to write: an agent cannot
    // reference a segment it is about to create. Naming them keeps a whole
    // batch of ops planable up front.
    leftId: z.string().optional(),
    rightId: z.string().optional(),
  }),
  z.object({
    op: z.literal("insert"),
    segment: SegmentInputSchema,
    after: z.string().nullable().optional(),
  }),
  z.object({ op: z.literal("delete"), segmentId: z.string() }),
  z.object({
    op: z.literal("trim"),
    segmentId: z.string(),
    inPoint: z.number().optional(),
    outPoint: z.number().optional(),
  }),
  z.object({ op: z.literal("reorder"), segmentId: z.string(), toIndex: z.number().int().min(0) }),
  z.object({ op: z.literal("setAudioOffset"), segmentId: z.string(), audioOffset: z.number() }),
  // id/easing/z/duration/params are all filled from the registry when omitted,
  // so an agent only has to supply target, type and (usually) at.
  z.object({
    op: z.literal("addEffect"),
    effect: EffectSchema.partial({ id: true, easing: true, z: true, duration: true, params: true }),
  }),
  z.object({ op: z.literal("removeEffect"), effectId: z.string() }),
  // `to` is derived from `from` rather than supplied: a transition can only sit
  // on a real, adjacent seam, and letting a caller name both ends invites a
  // transition between segments that are not neighbours.
  z.object({
    op: z.literal("setTransition"),
    from: z.string(),
    type: TransitionTypeSchema,
    duration: z.number().min(0).optional(),
  }),
  z.object({ op: z.literal("removeTransition"), from: z.string() }),
]);
export type Op = z.infer<typeof OpSchema>;

export class TimelineOpError extends Error {
  constructor(public readonly opIndex: number, public readonly op: Op, message: string) {
    super(`op[${opIndex}] ${op.op}: ${message}`);
    this.name = "TimelineOpError";
  }
}

function clone(tl: Timeline): Timeline {
  return {
    version: tl.version,
    segments: tl.segments.map((s) => ({ ...s })),
    effects: tl.effects.map((e) => ({ ...e, params: { ...e.params } })),
    // Carried through explicitly: omitting this would make every op silently
    // erase the transitions, which no test of a single op would catch.
    transitions: (tl.transitions ?? []).map((t) => ({ ...t })),
  };
}

function indexOfSegment(tl: Timeline, id: string): number {
  return tl.segments.findIndex((s) => s.id === id);
}

/**
 * Re-derives every transition's `to` from the CURRENT segment order, and drops
 * any that no longer describes a real seam.
 *
 * This is the same trap `split` fell into with effects, and it has a wider
 * blast radius here. A transition names two segments, so any op that changes
 * adjacency — delete, reorder, insert, split — can leave it pointing at a
 * segment that is no longer its neighbour. Left alone the concat would blend
 * two clips that are not next to each other, or subtract overlap for a seam
 * that no longer exists and desync every timecode after it.
 *
 * The rule: a transition FOLLOWS its `from` segment. Move that segment and the
 * transition moves with it, re-pointing at whatever now comes next. Delete that
 * segment, or make it last, and the transition goes with it — there is no seam
 * left for it to describe.
 *
 * Running this after every op rather than inside each one means a new op cannot
 * forget to do it.
 */
function normalizeTransitions(tl: Timeline): void {
  const order = new Map(tl.segments.map((s, i) => [s.id, i]));
  const seen = new Set<string>();
  tl.transitions = tl.transitions.flatMap((t) => {
    const i = order.get(t.from);
    if (i === undefined || i === tl.segments.length - 1) return [];
    // One transition per seam; a duplicate would be applied twice.
    if (seen.has(t.from)) return [];
    seen.add(t.from);
    return [{ ...t, to: tl.segments[i + 1].id }];
  });
}

/**
 * Applies ops in order, returning a NEW timeline. Throws TimelineOpError on the
 * first invalid op and leaves the input untouched — a partially applied edit is
 * worse than a rejected one, because the caller cannot tell what happened.
 */
export function applyOps(timeline: Timeline, ops: Op[]): Timeline {
  const tl = clone(timeline);

  ops.forEach((op, i) => {
    const fail = (msg: string): never => {
      throw new TimelineOpError(i, op, msg);
    };


    switch (op.op) {
      case "split": {
        const idx = indexOfSegment(tl, op.segmentId);
        if (idx === -1) fail(`no segment '${op.segmentId}'`);
        const seg = tl.segments[idx];
        const dur = segmentDuration(seg);
        // Strictly inside: splitting at a boundary would produce a zero-length
        // segment, which is never what the caller meant.
        if (op.at <= EPS || op.at >= dur - EPS) {
          fail(`split at ${op.at}s falls outside segment interior (0 - ${dur.toFixed(3)}s)`);
        }
        let left: Segment;
        let right: Segment;
        const leftId = op.leftId ?? seg.id;
        const rightId = op.rightId ?? randomUUID();
        if (leftId !== seg.id && indexOfSegment(tl, leftId) !== -1) fail(`leftId '${leftId}' already exists`);
        if (indexOfSegment(tl, rightId) !== -1) fail(`rightId '${rightId}' already exists`);
        if (seg.kind === "source") {
          const cut = seg.inPoint + op.at;
          left = { ...seg, id: leftId, outPoint: cut };
          right = { ...seg, id: rightId, inPoint: cut };
        } else {
          left = { ...seg, id: leftId, durationSeconds: op.at };
          right = { ...seg, id: rightId, durationSeconds: dur - op.at };
        }
        // Re-home effects across the cut. Without this a split silently orphans
        // them: an effect at t=8 on a 10s segment cut at 2s stayed attached to
        // the 2s head, sitting past its own end, and never fired.
        //
        // An effect STRADDLING the cut stays with the head (that is where it
        // begins) and has its duration clamped to the boundary — truncating at
        // a cut is what an editor would expect, and it beats rendering nothing.
        tl.effects = tl.effects.map((e) => {
          if (e.target !== seg.id) return e;
          if (e.at >= op.at) {
            // Boundary belongs to the tail, matching findSegmentAt's semantics.
            return { ...e, target: rightId, at: Number((e.at - op.at).toFixed(6)) };
          }
          const clamped =
            e.duration !== undefined && e.at + e.duration > op.at
              ? { ...e, duration: Number((op.at - e.at).toFixed(6)) }
              : e;
          return { ...clamped, target: leftId };
        });
        // The back half starts mid-shot, so an A/V split belonging to the
        // original head would be meaningless there.
        right.audioOffset = 0;

        // The transition on the seam AFTER this segment now belongs after the
        // TAIL, not the head. Normalisation cannot work this out on its own: it
        // matches on id, and when `leftId` renames the head the transition is
        // simply orphaned and dropped. When `leftId` defaults to the original
        // id it is worse — the transition survives, silently attached to the
        // internal seam the split just created, blending a clip into its own
        // second half.
        for (const tr of tl.transitions) {
          if (tr.from === seg.id) tr.from = rightId;
        }

        tl.segments.splice(idx, 1, left, right);
        break;
      }

      case "insert": {
        const withId = { ...op.segment, id: op.segment.id ?? randomUUID() } as Segment;
        if (indexOfSegment(tl, withId.id) !== -1) fail(`segment id '${withId.id}' already exists`);
        if (withId.kind === "source" && withId.outPoint <= withId.inPoint + EPS) {
          fail(
            `source segment has non-positive duration (in ${withId.inPoint} >= out ${withId.outPoint})`
          );
        }
        if (op.after === undefined || op.after === null) {
          tl.segments.unshift(withId);
        } else {
          const idx = indexOfSegment(tl, op.after);
          if (idx === -1) fail(`no segment '${op.after}' to insert after`);
          tl.segments.splice(idx + 1, 0, withId);
        }
        break;
      }

      case "delete": {
        const idx = indexOfSegment(tl, op.segmentId);
        if (idx === -1) fail(`no segment '${op.segmentId}'`);
        tl.segments.splice(idx, 1);
        // Effects are owned by their segment — orphaning them would leave the
        // document referencing something that no longer exists.
        tl.effects = tl.effects.filter((e) => e.target !== op.segmentId);
        break;
      }

      case "trim": {
        const idx = indexOfSegment(tl, op.segmentId);
        if (idx === -1) fail(`no segment '${op.segmentId}'`);
        const seg = tl.segments[idx];

        // A still has no in/out points to move — there is no underlying media
        // to slide a window over. Trimming one means changing how long it stays
        // on screen, so inPoint..outPoint is read as the new duration. Rejecting
        // trim on an image instead would force callers into a delete+insert
        // dance to change a number the segment already carries.
        if (seg.kind === "image") {
          const inPoint = op.inPoint ?? 0;
          const outPoint = op.outPoint ?? seg.durationSeconds;
          if (inPoint < -EPS) fail(`inPoint ${inPoint} is negative`);
          if (outPoint <= inPoint + EPS) fail(`outPoint ${outPoint} must exceed inPoint ${inPoint}`);
          tl.segments[idx] = { ...seg, durationSeconds: outPoint - inPoint };
          break;
        }

        if (seg.kind !== "source") fail("only source and image segments can be trimmed");
        const src = seg as SourceSegment;
        const inPoint = op.inPoint ?? src.inPoint;
        const outPoint = op.outPoint ?? src.outPoint;
        if (inPoint < -EPS) fail(`inPoint ${inPoint} is negative`);
        if (outPoint <= inPoint + EPS) fail(`outPoint ${outPoint} must exceed inPoint ${inPoint}`);
        if (src.srcDuration !== undefined && outPoint > src.srcDuration + EPS) {
          fail(`outPoint ${outPoint} exceeds source duration ${src.srcDuration}`);
        }
        tl.segments[idx] = { ...src, inPoint, outPoint };
        break;
      }

      case "reorder": {
        const idx = indexOfSegment(tl, op.segmentId);
        if (idx === -1) fail(`no segment '${op.segmentId}'`);
        if (op.toIndex >= tl.segments.length) {
          fail(`toIndex ${op.toIndex} out of range (${tl.segments.length} segments)`);
        }
        const [moved] = tl.segments.splice(idx, 1);
        tl.segments.splice(op.toIndex, 0, moved);
        break;
      }

      case "setAudioOffset": {
        const idx = indexOfSegment(tl, op.segmentId);
        if (idx === -1) fail(`no segment '${op.segmentId}'`);
        const seg = tl.segments[idx];
        const dur = segmentDuration(seg);
        // A split wider than the segment itself would slide this segment's audio
        // clean past its neighbour — always a bug, never an intent.
        if (Math.abs(op.audioOffset) >= dur - EPS) {
          fail(`audioOffset ${op.audioOffset}s exceeds segment duration ${dur.toFixed(3)}s`);
        }
        tl.segments[idx] = { ...seg, audioOffset: op.audioOffset };
        break;
      }

      case "addEffect": {
        const targetIdx = indexOfSegment(tl, op.effect.target);
        if (targetIdx === -1) fail(`no segment '${op.effect.target}' to attach the effect to`);
        const targetSeg = tl.segments[targetIdx];

        // Registry check: an unknown type or bad params used to validate, enter
        // the timeline, bust a cache key and then render nothing at all. Now it
        // is rejected here, with the list of what actually exists.
        const check = validateEffect(op.effect.type, op.effect.params, targetSeg.kind);
        if (!check.ok) fail(check.error!);

        const registryDef = getEffectDef(op.effect.type)!;
        const eff: Effect = {
          ...op.effect,
          id: op.effect.id ?? randomUUID(),
          at: op.effect.at ?? 0,
          easing: op.effect.easing ?? "ease-out",
          z: op.effect.z ?? registryDef.zIndex,
          duration: op.effect.duration ?? registryDef.defaultDuration,
          params: check.params!,
        };
        if (tl.effects.some((e) => e.id === eff.id)) fail(`effect id '${eff.id}' already exists`);

        const dur = segmentDuration(targetSeg);
        if (eff.at > dur + EPS) {
          fail(`effect starts at ${eff.at}s, past the end of its ${dur.toFixed(3)}s segment`);
        }
        tl.effects.push(eff);
        break;
      }

      case "setTransition": {
        const idx = indexOfSegment(tl, op.from);
        if (idx === -1) fail(`no segment '${op.from}'`);
        // The LAST segment has no seam after it. Allowing one there would
        // subtract overlap from a boundary that does not exist, so every
        // downstream timecode would be wrong by the blend length.
        if (idx === tl.segments.length - 1) {
          fail(`segment '${op.from}' is last — there is no seam after it`);
        }
        const to = tl.segments[idx + 1].id;
        const duration = op.duration ?? 0.5;

        // A blend cannot be longer than the shorter of the two clips it joins,
        // or it consumes a segment entirely and the arithmetic goes negative.
        // 40% is the practical bound: half would leave a clip that is nothing
        // but transition.
        const maxBlend = 0.4 * Math.min(
          segmentDuration(tl.segments[idx]),
          segmentDuration(tl.segments[idx + 1])
        );
        if (op.type !== "cut" && duration > maxBlend + EPS) {
          fail(
            `transition of ${duration}s exceeds 40% of the shorter adjacent segment ` +
            `(max ${maxBlend.toFixed(3)}s)`
          );
        }

        const existing = tl.transitions.findIndex((t) => t.from === op.from);
        const next: Transition = {
          id: existing >= 0 ? tl.transitions[existing].id : randomUUID(),
          from: op.from,
          to,
          type: op.type,
          duration,
        };
        if (existing >= 0) tl.transitions[existing] = next;
        else tl.transitions.push(next);
        break;
      }

      case "removeTransition": {
        const before = tl.transitions.length;
        tl.transitions = tl.transitions.filter((t) => t.from !== op.from);
        if (tl.transitions.length === before) fail(`no transition after '${op.from}'`);
        break;
      }

      case "removeEffect": {
        const before = tl.effects.length;
        tl.effects = tl.effects.filter((e) => e.id !== op.effectId);
        if (tl.effects.length === before) fail(`no effect '${op.effectId}'`);
        break;
      }
    }

    // After EVERY op, not inside each one — so a future op cannot forget to
    // keep the seams honest.
    normalizeTransitions(tl);
  });

  return tl;
}

/**
 * "Insert this at 42s" — the operation an editing agent actually reaches for.
 * Expands into split + insert, or a bare insert when the time already lands on
 * a segment boundary (splitting there would create a zero-length segment).
 */
export function insertAtOps(tl: Timeline, atSeconds: number, segment: Segment): Op[] {
  const total = timelineDuration(tl);
  if (atSeconds >= total - EPS) {
    const last = tl.segments[tl.segments.length - 1];
    return [{ op: "insert", segment, after: last ? last.id : null }];
  }
  const hit = findSegmentAt(tl, atSeconds);
  if (!hit) throw new Error(`insertAt: ${atSeconds}s is not on the timeline (0-${total.toFixed(3)}s)`);

  // Landing on this segment's first frame: no split needed, just go in front.
  if (hit.offsetInSegment <= EPS) {
    const prev = hit.index > 0 ? tl.segments[hit.index - 1] : null;
    return [{ op: "insert", segment, after: prev ? prev.id : null }];
  }
  return [
    { op: "split", segmentId: hit.segment.id, at: hit.offsetInSegment },
    { op: "insert", segment, after: hit.segment.id },
  ];
}
