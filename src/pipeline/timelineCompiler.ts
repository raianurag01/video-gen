import path from "path";
import { createHash } from "crypto";
import type { Effect, Segment, Timeline } from "./timeline";
import { segmentDuration } from "./timeline";
import { getEffectDef } from "./effects/registry";

// ─────────────────────────────────────────────────────────────────────────────
// Timeline -> render plan.
//
// Pure: takes a timeline and returns the ordered list of chunks that need to
// exist on disk for it to be concatenated, each with a content-addressed cache
// key. No ffmpeg, no filesystem, no Playwright — so the plan (including which
// chunks are reusable) is fully unit-testable.
//
// The cache key is the whole point. Today a single-scene edit re-renders every
// scene; with a content hash per segment, an edit invalidates only the chunk it
// actually changed and everything else is a hit.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Bump when a change to the rendering pipeline makes previously cached chunks
 * wrong (encoder settings, stage markup, normalization filters). Every cache key
 * folds this in, so bumping it invalidates the whole cache at once.
 */
// 2: captions burned into image chunks, and untimed captions paced across the
//    shot instead of shown all at once. Both change pixels without changing any
//    field the key already covers — the first render after the pacing fix
//    silently reused chunks with the old five-line block baked in, which is
//    precisely the failure this constant exists to prevent.
export const PIPELINE_VERSION = "2";

export interface RenderPresetKey {
  width: number;
  height: number;
  crf: number;
  ffmpegPreset: string;
  fps: number;
}

export interface RenderUnit {
  segmentId: string;
  kind: Segment["kind"];
  segment: Segment;
  effects: Effect[];
  /** Effects drawn inside the stage (or, later, over composited source). */
  stageEffects: Effect[];
  /** Effects applied as an ffmpeg filter pass over the finished chunk. */
  ffmpegEffects: Effect[];
  /**
   * Hash of the BASE chunk — segment content, preset, and stage-lane effects.
   * Deliberately excludes ffmpeg-lane effects so that tweaking a colour grade
   * reuses the expensive stage render instead of redoing it.
   */
  cacheKey: string;
  chunkPath: string;
  /** Hash of the base chunk PLUS its ffmpeg effects; null when there are none. */
  fxKey: string | null;
  /** Path of the graded chunk. Equals chunkPath when there are no fx. */
  finalChunkPath: string;
  durationSeconds: number;
}

export interface PlanOptions {
  cacheDir: string;
  preset: RenderPresetKey;
  /**
   * Per-segment fingerprint of the inputs the timeline itself does not carry —
   * narration text, the audio file, theme colours, art style, the stage file.
   * Anything omitted here is invisible to the cache, so a change to it will
   * serve a stale chunk.
   */
  fingerprints?: Record<string, string>;
}

/** Stable stringify: key order must not change the hash. */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`).join(",")}}`;
}

export function computeCacheKey(
  segment: Segment,
  effects: Effect[],
  preset: RenderPresetKey,
  fingerprint = ""
): string {
  // Effects are sorted so that adding two effects in either order yields the
  // same chunk — the rendered result does not depend on insertion order.
  const sorted = [...effects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // The segment id is deliberately EXCLUDED: two segments with identical
  // content should share a cached chunk even after a split renames one of them.
  const { id: _id, ...contentful } = segment as Segment & { id: string };
  const payload = stable({
    v: PIPELINE_VERSION,
    segment: contentful,
    effects: sorted.map(({ id: _eid, ...rest }) => rest),
    preset,
    fingerprint,
  });
  return createHash("sha1").update(payload).digest("hex");
}

export function planTimelineRender(timeline: Timeline, opts: PlanOptions): RenderUnit[] {
  const byTarget = new Map<string, Effect[]>();
  for (const eff of timeline.effects) {
    const list = byTarget.get(eff.target) ?? [];
    list.push(eff);
    byTarget.set(eff.target, list);
  }

  return timeline.segments.map((segment) => {
    const effects = byTarget.get(segment.id) ?? [];
    const stageEffects = effects.filter((e) => getEffectDef(e.type)?.lane !== "ffmpeg");
    const ffmpegEffects = effects.filter((e) => getEffectDef(e.type)?.lane === "ffmpeg");

    const cacheKey = computeCacheKey(
      segment,
      stageEffects,
      opts.preset,
      opts.fingerprints?.[segment.id] ?? ""
    );
    const chunkPath = path.join(opts.cacheDir, `${cacheKey}.mp4`);

    // Two-tier: the fx key builds ON the base key, so changing a grade keeps
    // the base chunk and only redoes the (cheap) filter pass.
    const fxKey = ffmpegEffects.length
      ? createHash("sha1").update(stable({ base: cacheKey, fx: ffmpegEffects.map(({ id: _i, ...r }) => r) })).digest("hex")
      : null;

    return {
      segmentId: segment.id,
      kind: segment.kind,
      segment,
      effects,
      stageEffects,
      ffmpegEffects,
      cacheKey,
      chunkPath,
      fxKey,
      finalChunkPath: fxKey ? path.join(opts.cacheDir, `${fxKey}.fx.mp4`) : chunkPath,
      durationSeconds: segmentDuration(segment),
    };
  });
}

/**
 * Splits a plan into the chunks that must be rendered and the ones already on
 * disk. `exists` is injected so this stays pure and testable.
 */
export function partitionPlan(
  plan: RenderUnit[],
  exists: (chunkPath: string) => boolean
): { toRender: RenderUnit[]; cached: RenderUnit[] } {
  const toRender: RenderUnit[] = [];
  const cached: RenderUnit[] = [];
  // De-dup by cache key: two identical segments on one timeline render once.
  const claimed = new Set<string>();
  for (const unit of plan) {
    if (exists(unit.chunkPath) || claimed.has(unit.cacheKey)) {
      cached.push(unit);
    } else {
      claimed.add(unit.cacheKey);
      toRender.push(unit);
    }
  }
  return { toRender, cached };
}
