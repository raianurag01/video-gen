// ─────────────────────────────────────────────────────────────────────────────
// Semantic keyframe selection.
//
// Sending every frame of a video to a multimodal model is the single most
// expensive mistake available in this codebase. Most consecutive frames are
// near-identical, and a model gains nothing from the ninth copy of the same
// shot — you pay full price per frame for redundant information.
//
// The published approach uses CLIP embeddings and cosine similarity between
// consecutive frames. That needs a model, weights, and a runtime. This module
// implements the same IDEA with a perceptual fingerprint computed from the
// pixels directly: a difference hash for structure plus a coarse colour
// histogram. It catches what actually matters — hard cuts, camera moves, large
// content changes — deterministically, locally, and for free.
//
// The signature is deliberately embedding-shaped: `frameDistance` takes two
// fingerprints and returns 0..1. Swapping in real CLIP embeddings later means
// replacing the fingerprint function, not the selection logic.
// ─────────────────────────────────────────────────────────────────────────────

/** Grid size for the difference hash. 8x8 -> 64 comparisons -> 64-bit hash. */
const DHASH_SIZE = 8;
/** Bins per channel for the colour histogram. 4^3 = 64 buckets. */
const HIST_BINS = 4;

export interface FrameFingerprint {
  t: number;
  /** Structural hash: one bit per horizontal luminance comparison. */
  dhash: Uint8Array;
  /** Normalised colour histogram, sums to 1. */
  histogram: Float64Array;
}

export interface RawFrame {
  t: number;
  width: number;
  height: number;
  /** RGB or RGBA bytes, row-major. */
  pixels: Uint8Array;
  channels: 3 | 4;
}

function luminance(r: number, g: number, b: number): number {
  // Rec. 601 luma — cheap and closer to perceived brightness than a mean.
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Box-samples the frame down to a small luminance grid. Sampling rather than
 * true area-averaging keeps this fast; at 8x8 the difference is invisible to
 * the comparison that follows.
 */
function lumaGrid(frame: RawFrame, size: number): Float64Array {
  const grid = new Float64Array(size * size);
  const { width, height, pixels, channels } = frame;
  for (let gy = 0; gy < size; gy++) {
    for (let gx = 0; gx < size; gx++) {
      const x = Math.min(width - 1, Math.floor(((gx + 0.5) / size) * width));
      const y = Math.min(height - 1, Math.floor(((gy + 0.5) / size) * height));
      const i = (y * width + x) * channels;
      grid[gy * size + gx] = luminance(pixels[i], pixels[i + 1], pixels[i + 2]);
    }
  }
  return grid;
}

/**
 * Difference hash: each bit records whether a pixel is brighter than the one to
 * its right. Robust to brightness and contrast shifts, sensitive to structure —
 * exactly the trade needed to tell "same shot, slightly lit differently" from
 * "different shot".
 */
export function computeDHash(frame: RawFrame): Uint8Array {
  // One extra column so every cell has a right-hand neighbour.
  const grid = lumaGrid(frame, DHASH_SIZE + 1);
  const stride = DHASH_SIZE + 1;
  const bits = new Uint8Array(DHASH_SIZE * DHASH_SIZE);
  let k = 0;
  for (let y = 0; y < DHASH_SIZE; y++) {
    for (let x = 0; x < DHASH_SIZE; x++) {
      bits[k++] = grid[y * stride + x] > grid[y * stride + x + 1] ? 1 : 0;
    }
  }
  return bits;
}

/** Coarse RGB histogram — catches colour changes a luminance hash misses. */
export function computeHistogram(frame: RawFrame): Float64Array {
  const hist = new Float64Array(HIST_BINS * HIST_BINS * HIST_BINS);
  const { pixels, channels } = frame;
  const step = channels;
  let count = 0;
  for (let i = 0; i + 2 < pixels.length; i += step) {
    const r = Math.min(HIST_BINS - 1, (pixels[i] * HIST_BINS) >> 8);
    const g = Math.min(HIST_BINS - 1, (pixels[i + 1] * HIST_BINS) >> 8);
    const b = Math.min(HIST_BINS - 1, (pixels[i + 2] * HIST_BINS) >> 8);
    hist[r * HIST_BINS * HIST_BINS + g * HIST_BINS + b]++;
    count++;
  }
  if (count > 0) for (let i = 0; i < hist.length; i++) hist[i] /= count;
  return hist;
}

export function fingerprint(frame: RawFrame): FrameFingerprint {
  return { t: frame.t, dhash: computeDHash(frame), histogram: computeHistogram(frame) };
}

/** Fraction of differing bits, 0 (identical) to 1 (inverted). */
export function hammingDistance(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let diff = 0;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) diff++;
  return diff / n;
}

/**
 * Histogram intersection, expressed as a distance. Two frames sharing all their
 * colour mass score 0; two with none in common score 1.
 */
export function histogramDistance(a: Float64Array, b: Float64Array): number {
  const n = Math.min(a.length, b.length);
  let overlap = 0;
  for (let i = 0; i < n; i++) overlap += Math.min(a[i], b[i]);
  return Math.max(0, Math.min(1, 1 - overlap));
}

/**
 * Combined perceptual distance, 0..1. Structure is weighted higher than colour
 * because a cut between two shots of similar palette is still a cut, whereas a
 * colour grade shift within one shot is not.
 */
export function frameDistance(a: FrameFingerprint, b: FrameFingerprint, structureWeight = 0.7): number {
  const d = hammingDistance(a.dhash, b.dhash) * structureWeight;
  const c = histogramDistance(a.histogram, b.histogram) * (1 - structureWeight);
  return Math.min(1, d + c);
}

export interface KeyframeOptions {
  /** Minimum distance from the last KEPT frame before a frame is kept. */
  threshold?: number;
  /** Never drop below this cadence, so a static shot still gets sampled. */
  maxGapSeconds?: number;
  /** Never keep frames closer together than this. */
  minGapSeconds?: number;
  /** Hard cap; the most distinctive frames survive the trim. */
  maxFrames?: number;
}

export interface Keyframe {
  t: number;
  /** Distance from the previously kept frame. 1 for the first. */
  distance: number;
  reason: "first" | "change" | "max-gap";
}

/**
 * Picks the frames worth sending to a model.
 *
 * Distance is measured against the last frame KEPT, not the previous frame.
 * Comparing to the previous frame makes a slow pan look static forever — each
 * step is tiny, so nothing ever crosses the threshold, and the whole move is
 * represented by one frame from its start.
 */
export function selectKeyframes(
  prints: FrameFingerprint[],
  opts: KeyframeOptions = {}
): Keyframe[] {
  const {
    threshold = 0.18,
    maxGapSeconds = 4,
    minGapSeconds = 0.2,
    maxFrames = 60,
  } = opts;

  if (prints.length === 0) return [];
  const sorted = [...prints].sort((a, b) => a.t - b.t);

  const kept: Keyframe[] = [{ t: sorted[0].t, distance: 1, reason: "first" }];
  let anchor = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i];
    const gap = p.t - anchor.t;
    if (gap < minGapSeconds) continue;

    const dist = frameDistance(anchor, p);
    if (dist >= threshold) {
      kept.push({ t: p.t, distance: Number(dist.toFixed(4)), reason: "change" });
      anchor = p;
    } else if (gap >= maxGapSeconds) {
      // A long static stretch still deserves one sample, or a model reviewing
      // the clip would have no evidence the shot continued at all.
      kept.push({ t: p.t, distance: Number(dist.toFixed(4)), reason: "max-gap" });
      anchor = p;
    }
  }

  if (kept.length <= maxFrames) return kept;

  // Over budget: always keep the opening frame, then the most distinctive.
  const [first, ...rest] = kept;
  const survivors = rest
    .slice()
    .sort((a, b) => b.distance - a.distance)
    .slice(0, maxFrames - 1);
  return [first, ...survivors].sort((a, b) => a.t - b.t);
}

export interface KeyframeReport {
  sampled: number;
  kept: number;
  droppedPercent: number;
}

export function keyframeReport(sampled: number, kept: number): KeyframeReport {
  return {
    sampled,
    kept,
    droppedPercent: sampled > 0 ? Number((((sampled - kept) / sampled) * 100).toFixed(1)) : 0,
  };
}
