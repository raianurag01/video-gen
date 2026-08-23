// Making a set of photographs look like one film.
//
// Ten photographs from ten photographers arrive with ten different exposures,
// contrasts and colour casts. Cut back to back they read as a mood board rather
// than a piece — observed directly on the first real render, where a neon
// blue-purple arena cut to a clinical white kiosk cut to a black-and-red
// portrait. Each image was individually fine. The sequence was not.
//
// This is the pass that fixes it, and it is deliberately a SET-level operation.
// Every other effect in the system is a property of one segment; a shot match
// cannot be, because "correct" here means "closer to the other shots", which is
// unknowable from one image alone.
//
// Pure: takes measured statistics in, returns grade parameters out. Measuring
// (an ffmpeg signalstats pass) lives in services/, so all the arithmetic that
// decides whether the output looks professional or garish is unit-testable
// without decoding a frame.

/** What one image measures at, from ffmpeg's `signalstats`. */
export interface ShotStats {
  segmentId: string;
  /** Mean luma, 0-255. */
  yavg: number;
  /** Luma spread (max-min or stddev-derived), 0-255. Drives contrast matching. */
  yspread: number;
  /** Mean chroma U and V, 0-255, both 128 at perfectly neutral. */
  uavg: number;
  vavg: number;
  /**
   * Chroma SPREAD on each axis, 0-255. This is the saturation signal, and the
   * mean above is not.
   *
   * Measured on the real set, mean chroma sat within ~2 units of neutral for
   * every shot, so a metric built on it produced no correction at all. The
   * reason is that the mean describes CAST, not colourfulness: a vivid frame
   * holding both warm and cool areas averages to neutral and scores as grey.
   * How far chroma ranges across the frame is what the eye reads as saturation.
   */
  uspread: number;
  vspread: number;
}

/** Parameters for the registry's existing `grade` effect. */
export interface GradeParams {
  brightness: number;
  contrast: number;
  saturation: number;
}

export interface ShotMatchResult {
  segmentId: string;
  params: GradeParams;
  /** True when the correction was large enough to be worth an ffmpeg pass. */
  needed: boolean;
}

/**
 * How far a single shot may be moved.
 *
 * A shot match nudges outliers toward the group; it does not make every shot
 * identical. Pushed too far it destroys the thing that made each photograph
 * worth choosing, and heavy per-shot correction looks worse than the
 * inconsistency it was fixing — crushed blacks and grey skin. These bounds are
 * what keeps the pass conservative.
 */
export const LIMITS = {
  brightness: 0.12,      // eq brightness is -1..1; 0.12 is a visible but gentle lift
  contrastLow: 0.85,
  contrastHigh: 1.2,
  saturationLow: 0.85,
  saturationHigh: 1.25,
} as const;

/**
 * Below this, the correction is invisible and not worth an extra encode.
 * The two-tier cache means an fx pass is cheap, but not free.
 */
export const NEGLIGIBLE = {
  brightness: 0.015,
  contrast: 0.03,
  saturation: 0.03,
} as const;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * The look the whole set is pulled toward.
 *
 * The MEDIAN, not the mean. One heavily stylised frame — a near-black portrait
 * with a red laser across it — drags a mean far enough to mis-grade every other
 * shot in the set. The median ignores it, which is precisely the behaviour
 * wanted: the outlier should move toward the group, not the group toward the
 * outlier.
 */
export function computeTarget(stats: ShotStats[]): Omit<ShotStats, "segmentId"> {
  return {
    yavg: median(stats.map((s) => s.yavg)),
    yspread: median(stats.map((s) => s.yspread)),
    uavg: median(stats.map((s) => s.uavg)),
    vavg: median(stats.map((s) => s.vavg)),
    uspread: median(stats.map((s) => s.uspread)),
    vspread: median(stats.map((s) => s.vspread)),
  };
}

/**
 * Per-shot grade parameters that pull each image toward the set's median look.
 *
 * `strength` is how much of the measured gap to close, 0..1. Full correction
 * flattens the set into sameness, so the default closes roughly two-thirds and
 * leaves each photograph recognisably itself.
 */
export function planShotMatch(stats: ShotStats[], strength = 0.65): ShotMatchResult[] {
  // A single shot has nothing to match against. Returning identity rather than
  // "no result" keeps callers from having to special-case set size.
  if (stats.length < 2) {
    return stats.map((s) => ({
      segmentId: s.segmentId,
      params: { brightness: 0, contrast: 1, saturation: 1 },
      needed: false,
    }));
  }

  const target = computeTarget(stats);
  const k = clamp(strength, 0, 1);

  return stats.map((s) => {
    // Brightness: eq's brightness is an additive offset on normalised luma, so
    // the 0-255 gap converts by /255.
    const brightness = clamp(
      ((target.yavg - s.yavg) / 255) * k,
      -LIMITS.brightness,
      LIMITS.brightness
    );

    // Contrast: ratio of spreads. A flat shot needs >1, a punchy one <1.
    // Guarded against a degenerate near-zero spread (a near-solid frame), which
    // would otherwise demand an enormous multiplier.
    const spread = Math.max(1, s.yspread);
    const rawContrast = target.yspread / spread;
    const contrast = clamp(
      1 + (rawContrast - 1) * k,
      LIMITS.contrastLow,
      LIMITS.contrastHigh
    );

    // Saturation from chroma SPREAD, not from mean distance to neutral. eq has
    // no hue control, so a colour CAST cannot be corrected here in any case —
    // only how colourful each shot reads can be matched.
    const chroma = (x: ShotStats | Omit<ShotStats, "segmentId">) =>
      Math.hypot(x.uspread, x.vspread);
    const ownChroma = chroma(s);
    const targetChroma = chroma(target);

    // A ratio between two near-monochrome shots is meaningless, and taking it
    // anyway is a real bug a consistency test caught: a set of perfectly matched
    // GREY images measures zero on both sides, and 0/0 fell through to the lower
    // clamp — quietly desaturating every shot in an already-consistent set.
    const NEUTRAL_FLOOR = 2; // in 0-255 chroma units; below this the frame is monochrome
    const saturation =
      ownChroma < NEUTRAL_FLOOR || targetChroma < NEUTRAL_FLOOR
        ? 1
        : clamp(
            1 + (targetChroma / ownChroma - 1) * k,
            LIMITS.saturationLow,
            LIMITS.saturationHigh
          );

    const needed =
      Math.abs(brightness) > NEGLIGIBLE.brightness ||
      Math.abs(contrast - 1) > NEGLIGIBLE.contrast ||
      Math.abs(saturation - 1) > NEGLIGIBLE.saturation;

    return {
      segmentId: s.segmentId,
      params: {
        brightness: Number(brightness.toFixed(4)),
        contrast: Number(contrast.toFixed(4)),
        saturation: Number(saturation.toFixed(4)),
      },
      needed,
    };
  });
}

/**
 * Shot-match results as `addEffect` ops against the registry's `grade` effect.
 *
 * Only shots that actually need correcting get an op, so an already-consistent
 * set costs nothing and its chunks stay cached.
 */
export function planShotMatchOps(
  stats: ShotStats[],
  strength?: number
): Array<{
  op: "addEffect";
  // Spread into an index-signature record rather than GradeParams: the Op union
  // types `params` as Record<string, unknown>, and an interface without an
  // index signature is not assignable to it. Doing the widening here keeps
  // every caller free of a cast.
  effect: { target: string; type: "grade"; at: number; params: Record<string, unknown> };
}> {
  return planShotMatch(stats, strength)
    .filter((r) => r.needed)
    .map((r) => ({
      op: "addEffect" as const,
      effect: { target: r.segmentId, type: "grade" as const, at: 0, params: { ...r.params } },
    }));
}
