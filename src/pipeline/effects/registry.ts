import { z } from "zod";

// ─────────────────────────────────────────────────────────────────────────────
// The effect registry — one table that drives everything.
//
// Before this existed, `type` was an unvalidated string and `params` an
// unvalidated record. `{ type: "make_it_pop", params: { scale: "banana" } }`
// passed validation, entered the timeline, busted a cache key, and then
// rendered nothing at all — with no feedback to whoever asked for it. For an
// agent-driven editor that is the worst possible failure mode: silent, and
// indistinguishable from success.
//
// This table is now the single source of truth for validation, renderer
// dispatch, the schema agents emit against, and the effect picker in any UI.
// Adding an effect is one entry here, not five edits across the codebase.
//
// IMPORTANT: this module must not import from ../timeline — the dependency runs
// one way (timeline -> registry) so there is no cycle.
// ─────────────────────────────────────────────────────────────────────────────

export type EffectLane = "ffmpeg" | "stage";
export type SegmentKind = "source" | "generated" | "image";

export const EasingSchema = z.enum(["linear", "ease-in", "ease-out", "ease-in-out"]);
export type Easing = z.infer<typeof EasingSchema>;

/** What a lane handler is told about the chunk it is decorating. */
export interface EffectCtx {
  width: number;
  height: number;
  fps: number;
  /** Duration of the segment the effect is attached to. */
  segmentDuration: number;
  /** Effect start, relative to the segment. */
  at: number;
  duration: number;
}

export interface EffectDef<P = unknown> {
  type: string;
  lane: EffectLane;
  /** Segment kinds this can legally attach to. */
  appliesTo: SegmentKind[];
  params: z.ZodType<P>;
  /** Used when the caller gives no explicit duration. */
  defaultDuration: number;
  /** Stacking order for overlapping visuals; higher paints on top. */
  zIndex: number;
  /** One-line human/agent-readable summary of a configured instance. */
  describe: (p: P) => string;
  /** ffmpeg lane only: the filter fragment to insert. Step 2 wires these up. */
  ffmpeg?: (p: P, ctx: EffectCtx) => string;
}


// ── ffmpeg filter helpers ───────────────────────────────────────────────────

/** The time window an effect is active, as an ffmpeg `enable` expression. */
function window(ctx: EffectCtx): string {
  return `between(t,${ctx.at.toFixed(3)},${(ctx.at + ctx.duration).toFixed(3)})`;
}

/**
 * A "tent" ramp: 0 at the window edges, 1 at its midpoint. Gives a move that
 * goes out and comes back — which is what a punch is. `T` is the caller's time
 * expression, because zoompan counts frames while most filters use seconds.
 */
function tent(T: string, at: number, duration: number): string {
  const mid = at + duration / 2;
  const half = Math.max(0.001, duration / 2);
  return `(1-abs((${T}-${mid.toFixed(3)})/${half.toFixed(3)}))`;
}

/**
 * zoompan is the only reliable way to animate a zoom in ffmpeg: `crop` cannot
 * change size per frame, and `scale` needs a constant. It counts OUTPUT frames
 * (`on`), so time is `on/fps`.
 */
function zoompanExpr(zExpr: string, ctx: EffectCtx, pan?: PanExpr): string {
  const x = pan?.x ?? `iw/2-(iw/zoom/2)`;
  const y = pan?.y ?? `ih/2-(ih/zoom/2)`;
  return (
    `zoompan=z='${zExpr}'` +
    `:x='${x}':y='${y}'` +
    `:d=1:s=${ctx.width}x${ctx.height}:fps=${ctx.fps}`
  );
}

interface PanExpr { x: string; y: string; }

export type PanDirection = "none" | "left" | "right" | "up" | "down";

/**
 * Drift expressions for a pan across the zoomed-in crop window.
 *
 * `iw-iw/zoom` is the furthest the crop's origin may sit at the CURRENT frame's
 * zoom, so every offset below is expressed as a fraction of that live range.
 * The window therefore stays inside the frame at every frame with no clamping —
 * including at zoom=1, where the range collapses to zero and the pan
 * degenerates harmlessly to centred.
 *
 * That collapse is the thing to understand rather than work around: pan range
 * is a function of how far in you are, so a move starting at fromScale=1.0 has
 * literally nowhere to go on its first frame. A visible pan needs headroom, and
 * supplying it is the planner's job. Here it simply produces no motion instead
 * of an invalid crop.
 *
 * The travel is centred on the middle of the frame, so a pan reveals equally on
 * both sides rather than starting hard against one edge.
 *
 * `amount` scales the traversal. Crossing the full available range in a few
 * seconds is a whip-pan; a third of it is the documentary drift we want.
 */
function panExpr(direction: PanDirection, amount: number, prog: string): PanExpr | undefined {
  if (direction === "none") return undefined;
  const a = Math.max(0, Math.min(1, amount)).toFixed(3);
  const xr = `(iw-iw/zoom)`;
  const yr = `(ih-ih/zoom)`;
  const mid = (r: string) => `${r}/2`;
  const off = (r: string, sign: number) =>
    `${mid(r)}${sign >= 0 ? "+" : "-"}${r}/2*${a}*(2*${prog}-1)`;
  switch (direction) {
    case "right": return { x: off(xr, 1), y: mid(yr) };
    case "left":  return { x: off(xr, -1), y: mid(yr) };
    case "down":  return { x: mid(xr), y: off(yr, 1) };
    case "up":    return { x: mid(xr), y: off(yr, -1) };
  }
}

// Small helper so each definition stays readable.
function def<P>(d: EffectDef<P>): EffectDef<P> {
  return d;
}

const pct = (n: number) => `${(n * 100).toFixed(0)}%`;

// ── Transform / camera (ffmpeg lane) ────────────────────────────────────────

const ZoomPunchParams = z.object({
  scale: z.number().min(1).max(3).default(1.15),
});

const KenBurnsParams = z.object({
  fromScale: z.number().min(1).max(3).default(1.0),
  toScale: z.number().min(1).max(3).default(1.12),
  direction: z.enum(["in", "out"]).default("in"),
  /**
   * Lateral drift. Without this every move is a dead-centre push, and a
   * sequence of them all look alike no matter how in/out is alternated — which
   * is exactly what "a script assembled this" looks like.
   */
  pan: z.enum(["none", "left", "right", "up", "down"]).default("none"),
  /** Fraction of the available travel to cross. 1.0 is a whip-pan. */
  panAmount: z.number().min(0).max(1).default(0.35),
});

// ── Colour / look (ffmpeg lane) ─────────────────────────────────────────────

const DesaturateParams = z.object({
  amount: z.number().min(0).max(1).default(0.6),
});

const VignetteParams = z.object({
  strength: z.number().min(0).max(1).default(0.4),
});

const GradeParams = z.object({
  brightness: z.number().min(-1).max(1).default(0),
  contrast: z.number().min(0).max(3).default(1),
  saturation: z.number().min(0).max(3).default(1),
});

// ── Time (ffmpeg lane) ──────────────────────────────────────────────────────

const SpeedRampParams = z.object({
  // >1 is faster. Audio is dropped for anything but 1.0 because pitch-correct
  // resampling across a ramp is its own problem.
  speed: z.number().min(0.25).max(4).default(1.5),
});

const FreezeFrameParams = z.object({
  holdSeconds: z.number().min(0.1).max(10).default(1),
});

// ── Motion graphics (stage lane) — the differentiating tier ─────────────────

const LowerThirdParams = z.object({
  title: z.string().min(1),
  subtitle: z.string().default(""),
  position: z.enum(["bottom-left", "bottom-center", "top-left"]).default("bottom-left"),
});

const CalloutParams = z.object({
  label: z.string().min(1),
  // Normalised 0-1 so a callout survives a change of canvas size.
  x: z.number().min(0).max(1).default(0.5),
  y: z.number().min(0).max(1).default(0.5),
  style: z.enum(["arrow", "circle", "box"]).default("arrow"),
});

const CounterParams = z.object({
  from: z.number().default(0),
  to: z.number(),
  prefix: z.string().default(""),
  suffix: z.string().default(""),
  decimals: z.number().int().min(0).max(3).default(0),
});

const QuoteCardParams = z.object({
  quote: z.string().min(1),
  attribution: z.string().default(""),
});

const ProgressBarParams = z.object({
  position: z.enum(["top", "bottom"]).default("top"),
  color: z.string().default("#FFE31A"),
});

// ── The table ───────────────────────────────────────────────────────────────

export const EFFECT_DEFS: Array<EffectDef<any>> = [
  def({
    type: "zoom_punch",
    lane: "ffmpeg",
    appliesTo: ["source", "generated", "image"],
    params: ZoomPunchParams,
    defaultDuration: 0.4,
    zIndex: 0,
    describe: (p) => `punch in to ${p.scale.toFixed(2)}x`,
    ffmpeg: (p, ctx) => {
      const T = `(on/${ctx.fps})`;
      const ramp = tent(T, ctx.at, ctx.duration);
      const z = `if(between(${T},${ctx.at.toFixed(3)},${(ctx.at + ctx.duration).toFixed(3)}),1+${(p.scale - 1).toFixed(4)}*${ramp},1)`;
      return zoompanExpr(z, ctx);
    },
  }),
  def({
    type: "ken_burns",
    lane: "ffmpeg",
    appliesTo: ["source", "generated", "image"],
    params: KenBurnsParams,
    defaultDuration: 4,
    zIndex: 0,
    describe: (p) =>
      `slow ${p.direction} from ${p.fromScale}x to ${p.toScale}x` +
      (p.pan === "none" ? "" : `, drifting ${p.pan}`),
    ffmpeg: (p, ctx) => {
      const T = `(on/${ctx.fps})`;
      const from = p.direction === "out" ? p.toScale : p.fromScale;
      const to = p.direction === "out" ? p.fromScale : p.toScale;
      const span = Math.max(0.001, ctx.duration);
      // Linear drift across the window, holding the end value afterwards.
      const prog = `min(1,max(0,(${T}-${ctx.at.toFixed(3)})/${span.toFixed(3)}))`;
      const z = `${from.toFixed(4)}+(${(to - from).toFixed(4)})*${prog}`;
      return zoompanExpr(z, ctx, panExpr(p.pan, p.panAmount, prog));
    },
  }),
  def({
    type: "desaturate",
    lane: "ffmpeg",
    appliesTo: ["source", "generated", "image"],
    params: DesaturateParams,
    defaultDuration: 1,
    zIndex: 0,
    describe: (p) => `drain ${pct(p.amount)} of the colour`,
    ffmpeg: (p, ctx) => `eq=saturation=${(1 - p.amount).toFixed(3)}:enable='${window(ctx)}'`,
  }),
  def({
    type: "vignette",
    lane: "ffmpeg",
    appliesTo: ["source", "generated", "image"],
    params: VignetteParams,
    defaultDuration: 1,
    zIndex: 0,
    describe: (p) => `vignette at ${pct(p.strength)}`,
    // A tighter angle darkens the corners harder; PI/5..PI/2.5 is a usable range.
    ffmpeg: (p, ctx) => `vignette=angle=${(Math.PI / 5 + (Math.PI / 2.5 - Math.PI / 5) * (1 - p.strength)).toFixed(4)}:enable='${window(ctx)}'`,
  }),
  def({
    type: "grade",
    lane: "ffmpeg",
    appliesTo: ["source", "generated", "image"],
    params: GradeParams,
    defaultDuration: 1,
    zIndex: 0,
    describe: (p) => `grade b${p.brightness} c${p.contrast} s${p.saturation}`,
    ffmpeg: (p, ctx) =>
      `eq=brightness=${p.brightness.toFixed(3)}:contrast=${p.contrast.toFixed(3)}:saturation=${p.saturation.toFixed(3)}:enable='${window(ctx)}'`,
  }),
  def({
    type: "speed_ramp",
    lane: "ffmpeg",
    appliesTo: ["source"],
    params: SpeedRampParams,
    defaultDuration: 1,
    zIndex: 0,
    describe: (p) => `${p.speed}x speed`,
  }),
  def({
    type: "freeze_frame",
    lane: "ffmpeg",
    appliesTo: ["source"],
    params: FreezeFrameParams,
    defaultDuration: 1,
    zIndex: 0,
    describe: (p) => `freeze for ${p.holdSeconds}s`,
  }),
  def({
    type: "lower_third",
    lane: "stage",
    appliesTo: ["source", "generated"],
    params: LowerThirdParams,
    defaultDuration: 3.5,
    zIndex: 20,
    describe: (p) => `lower third "${p.title}"`,
  }),
  def({
    type: "callout",
    lane: "stage",
    appliesTo: ["source", "generated"],
    params: CalloutParams,
    defaultDuration: 2.5,
    zIndex: 30,
    describe: (p) => `${p.style} callout "${p.label}"`,
  }),
  def({
    type: "counter",
    lane: "stage",
    appliesTo: ["source", "generated"],
    params: CounterParams,
    defaultDuration: 1.5,
    zIndex: 25,
    describe: (p) => `count ${p.from} to ${p.to}`,
  }),
  def({
    type: "quote_card",
    lane: "stage",
    appliesTo: ["source", "generated"],
    params: QuoteCardParams,
    defaultDuration: 4,
    zIndex: 20,
    describe: (p) => `quote card "${p.quote.slice(0, 40)}"`,
  }),
  def({
    type: "progress_bar",
    lane: "stage",
    appliesTo: ["source", "generated"],
    params: ProgressBarParams,
    defaultDuration: 0,
    zIndex: 40,
    describe: (p) => `${p.position} progress bar`,
  }),
];

const BY_TYPE = new Map(EFFECT_DEFS.map((d) => [d.type, d]));

export function getEffectDef(type: string): EffectDef<any> | undefined {
  return BY_TYPE.get(type);
}

export function listEffectTypes(): string[] {
  return EFFECT_DEFS.map((d) => d.type).sort();
}

export function listEffects(): Array<{
  type: string;
  lane: EffectLane;
  appliesTo: SegmentKind[];
  defaultDuration: number;
  zIndex: number;
}> {
  return EFFECT_DEFS.map(({ type, lane, appliesTo, defaultDuration, zIndex }) => ({
    type, lane, appliesTo, defaultDuration, zIndex,
  }));
}

export interface EffectValidation {
  ok: boolean;
  error?: string;
  /** Params after defaults are filled in. */
  params?: Record<string, unknown>;
  def?: EffectDef<any>;
}

/**
 * Validates an effect against the registry.
 *
 * `segmentKind` is optional so a caller can check a type in isolation; when
 * supplied, an effect is also rejected for a segment it cannot legally attach
 * to — a lower third on imported footage is impossible until the stage can
 * composite source video, and failing loudly beats rendering nothing.
 */
export function validateEffect(
  type: string,
  params: unknown,
  segmentKind?: SegmentKind
): EffectValidation {
  const d = BY_TYPE.get(type);
  if (!d) {
    return { ok: false, error: `unknown effect type '${type}'. Known types: ${listEffectTypes().join(", ")}` };
  }
  if (segmentKind && !d.appliesTo.includes(segmentKind)) {
    return {
      ok: false,
      error: `effect '${type}' cannot attach to a ${segmentKind} segment (allowed: ${d.appliesTo.join(", ")})`,
    };
  }
  // An ffmpeg-lane effect with no filter implementation would validate, plan,
  // and then render nothing — the exact silent failure this registry exists to
  // prevent. speed_ramp and freeze_frame land here on purpose: both CHANGE THE
  // DURATION of a segment, which the timeline's arithmetic does not yet model,
  // so shipping them would silently desync everything downstream.
  if (d.lane === "ffmpeg" && !d.ffmpeg) {
    return { ok: false, error: `effect '${type}' is defined but not yet renderable — not available` };
  }
  const parsed = d.params.safeParse(params ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return { ok: false, error: `invalid params for '${type}' — ${detail}` };
  }
  return { ok: true, params: parsed.data as Record<string, unknown>, def: d };
}

/** Easing curves, shared by both lanes so timing matches between them. */
export function applyEasing(progress: number, easing: Easing = "linear"): number {
  const t = Math.min(1, Math.max(0, progress));
  switch (easing) {
    case "ease-in": return t * t;
    case "ease-out": return 1 - (1 - t) * (1 - t);
    case "ease-in-out": return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    default: return t;
  }
}
