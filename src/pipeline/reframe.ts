// ─────────────────────────────────────────────────────────────────────────────
// Auto-reframe: 16:9 -> 9:16 with subject tracking.
//
// Detection (where is the subject?) is pluggable and expensive. Everything in
// this file is the part that decides how the crop MOVES, and it is pure, so the
// behaviour that actually determines whether the output looks professional or
// seasick is testable without decoding a single frame.
//
// The three rules that separate a usable auto-reframe from an unusable one:
//   1. Clamp — the crop window may never leave the source frame.
//   2. Hysteresis — ignore small wobbles, or the camera jitters constantly.
//   3. Smoothing — move between positions gradually, never snap.
// ─────────────────────────────────────────────────────────────────────────────

export interface SubjectSample {
  /** Seconds into the clip. */
  t: number;
  /** Subject centre on the X axis, in source pixels. */
  centerX: number;
  /** 0-1 detector confidence; low-confidence samples are ignored. */
  confidence?: number;
}

export interface CropKeyframe {
  t: number;
  /** Left edge of the crop window, in source pixels. */
  x: number;
}

export interface CropSize {
  width: number;
  height: number;
}

/**
 * Largest crop of `targetAspect` that fits inside the source.
 * For 1920x1080 -> 9:16 this is 607x1080 (odd widths are rounded down to even,
 * because H.264 will not encode an odd dimension).
 */
export function targetCropSize(srcW: number, srcH: number, targetAspect: number): CropSize {
  let w = Math.round(srcH * targetAspect);
  let h = srcH;
  if (w > srcW) {
    w = srcW;
    h = Math.round(srcW / targetAspect);
  }
  return { width: Math.max(2, w - (w % 2)), height: Math.max(2, h - (h % 2)) };
}

export interface CropPathOptions {
  srcWidth: number;
  cropWidth: number;
  /**
   * How far (in source px) the subject must drift from the current crop centre
   * before the camera commits to moving. Below this the crop holds still.
   * Too low and the frame jitters between two speakers; too high and it lags.
   */
  deadZonePx?: number;
  /** 0-1 exponential smoothing factor. Lower = heavier damping = slower moves. */
  smoothing?: number;
  /** Max crop travel per second, in source px. Caps whip-pans. */
  maxSpeedPxPerSec?: number;
  /** Drop samples the detector was unsure about. */
  minConfidence?: number;
}

/**
 * Turns noisy per-sample subject positions into a crop path a viewer can watch.
 *
 * Samples below `minConfidence` are discarded rather than trusted-and-smoothed:
 * a confident wrong position drags the whole path toward it, whereas a gap is
 * simply held through.
 */
export function computeCropPath(
  samples: SubjectSample[],
  opts: CropPathOptions
): CropKeyframe[] {
  const {
    srcWidth,
    cropWidth,
    deadZonePx = cropWidth * 0.12,
    smoothing = 0.12,
    maxSpeedPxPerSec = cropWidth * 0.6,
    minConfidence = 0.3,
  } = opts;

  const maxX = Math.max(0, srcWidth - cropWidth);
  const clamp = (x: number) => Math.min(maxX, Math.max(0, x));
  const centred = clamp((srcWidth - cropWidth) / 2);

  const usable = samples
    .filter((s) => (s.confidence ?? 1) >= minConfidence)
    .sort((a, b) => a.t - b.t);

  if (usable.length === 0) {
    return [{ t: 0, x: centred }];
  }

  const out: CropKeyframe[] = [];
  // Start already framed on the subject — easing in from centre would waste the
  // opening second, which is the only second that reliably gets watched.
  let currentX = clamp(usable[0].centerX - cropWidth / 2);
  let lastT = usable[0].t;
  out.push({ t: 0, x: Number(currentX.toFixed(2)) });

  for (const s of usable) {
    const desiredX = clamp(s.centerX - cropWidth / 2);
    const dt = Math.max(1e-3, s.t - lastT);

    const currentCentre = currentX + cropWidth / 2;
    // Hold still unless the subject has genuinely left the dead zone.
    if (Math.abs(s.centerX - currentCentre) > deadZonePx) {
      const eased = currentX + (desiredX - currentX) * smoothing;
      const maxStep = maxSpeedPxPerSec * dt;
      const delta = Math.max(-maxStep, Math.min(maxStep, eased - currentX));
      currentX = clamp(currentX + delta);
    }

    lastT = s.t;
    const prev = out[out.length - 1];
    // Skip keyframes that say nothing — they only bloat the filter expression.
    if (Math.abs(currentX - prev.x) >= 0.5 || s.t - prev.t > 2) {
      out.push({ t: Number(s.t.toFixed(3)), x: Number(currentX.toFixed(2)) });
    }
  }

  return out;
}

/**
 * Builds the ffmpeg `x` expression for an animated crop: piecewise-linear
 * interpolation between keyframes, nested innermost-last.
 *
 * ffmpeg has no keyframe primitive for crop, so this compiles the path into one
 * nested if() chain. Keyframes are capped because the expression is parsed per
 * frame and an unbounded chain becomes a real decode cost.
 */
export function buildCropXExpression(keyframes: CropKeyframe[], maxKeyframes = 120): string {
  if (keyframes.length === 0) return "0";
  let kfs = keyframes;
  if (kfs.length > maxKeyframes) {
    // Uniform decimation keeps the overall movement while shedding detail the
    // viewer cannot perceive anyway.
    const stride = Math.ceil(kfs.length / maxKeyframes);
    kfs = kfs.filter((_, i) => i % stride === 0);
    if (kfs[kfs.length - 1] !== keyframes[keyframes.length - 1]) {
      kfs.push(keyframes[keyframes.length - 1]);
    }
  }
  if (kfs.length === 1) return kfs[0].x.toFixed(2);

  // Build from the tail backwards so each segment nests inside the previous.
  let expr = kfs[kfs.length - 1].x.toFixed(2);
  for (let i = kfs.length - 2; i >= 0; i--) {
    const a = kfs[i];
    const b = kfs[i + 1];
    const span = Math.max(1e-3, b.t - a.t);
    const slope = (b.x - a.x) / span;
    const lerp = `(${a.x.toFixed(2)}+(t-${a.t.toFixed(3)})*${slope.toFixed(4)})`;
    expr = `if(lt(t,${b.t.toFixed(3)}),${lerp},${expr})`;
  }
  return expr;
}

/** Complete filter chain: animated crop, then scale to the delivery frame. */
export function buildReframeFilter(
  keyframes: CropKeyframe[],
  crop: CropSize,
  target: CropSize
): string {
  const xExpr = buildCropXExpression(keyframes);
  return [
    `crop=w=${crop.width}:h=${crop.height}:x='${xExpr}':y=0`,
    `scale=${target.width}:${target.height}`,
    "setsar=1",
  ].join(",");
}

/**
 * Most frames one reframe job may sample. A paid detector bills per frame, so
 * the count has to be bounded by the job, not by the input: a two-hour talk at
 * 0.5 s is 14,400 frames.
 */
export const MAX_REFRAME_SAMPLES = 600;

/**
 * Even sample timestamps across a clip, for driving a detector. A long clip
 * gets a wider interval rather than more frames than `maxSamples`.
 */
export function sampleTimes(durationSeconds: number, intervalSeconds = 0.5, maxSamples = MAX_REFRAME_SAMPLES): number[] {
  const out: number[] = [];
  const step = Math.max(intervalSeconds, durationSeconds / Math.max(1, maxSamples));
  for (let t = 0; t < durationSeconds && out.length < maxSamples; t += step) {
    out.push(Number(t.toFixed(3)));
  }
  return out;
}
