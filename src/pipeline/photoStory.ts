import type { Op } from "./timeline";

// Turning a pile of photographs into something that reads as edited.
//
// Every piece this depends on now exists — image segments, Ken Burns with pan,
// shot matching, transitions — and none of them decide anything. This is where
// the decisions live, and it is deliberately pure: images and timings in, ops
// out. Nothing here touches ffmpeg, so the rules that determine whether the
// result looks made or assembled are unit-testable without rendering a frame.
//
// The rules are not arbitrary. Each one below fixes something visible in the
// first real renders.

export interface SourceImage {
  path: string;
  /** Pixel dimensions. Decides how far this image can be pushed before it softens. */
  width: number;
  height: number;
}

/** One spoken beat: the line this image illustrates. */
export interface Beat {
  start: number;
  end: number;
}

export type Timing =
  | { kind: "fixed"; secondsPerImage: number }
  /**
   * One beat per image. Explicit start/end pairs rather than a single list of
   * boundaries, because the SILENCE between beats is the signal the planner
   * needs and contiguous boundaries cannot express it. `pipeline/transcript.ts`
   * already produces exactly this from sentence boundaries and silences.
   */
  | { kind: "narration"; beats: Beat[] };

export interface PhotoStoryInput {
  images: SourceImage[];
  canvas: { width: number; height: number };
  /**
   * Fraction of each edge that may be cropped away by a viewer's container.
   * A background loop is cover-cropped to a box nobody knows at render time, so
   * a camera move must never push its subject outside this.
   */
  safeAreaInset: number;
  timing: Timing;
  loop: false | "seamless";
  /** Deterministic variety. The same seed always plans the same film. */
  seed?: number;
}

export interface PhotoStoryPlan {
  ops: Op[];
  /** Per-image decisions, exposed so a UI or an agent can explain the edit. */
  shots: ShotPlan[];
  /** Things the caller should know but that do not stop the plan. */
  warnings: string[];
  totalSeconds: number;
}

export interface ShotPlan {
  segmentId: string;
  path: string;
  durationSeconds: number;
  fit: "cover" | "contain" | "blur-pad";
  fromScale: number;
  toScale: number;
  direction: "in" | "out";
  pan: "none" | "left" | "right" | "up" | "down";
  panAmount: number;
  /** Why this shot moves the way it does. */
  note: string;
}

/** Deterministic PRNG, mirroring the stage renderer's mulberry32. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HORIZONTAL = ["left", "right"] as const;
const VERTICAL = ["up", "down"] as const;

/**
 * The largest zoom this image survives before it is being upscaled.
 *
 * A 4000px photograph on a 1080 canvas has enormous headroom; an 800px one has
 * none and turns to mush the moment it is pushed. Returns 1.0 when the image is
 * already being enlarged to fill the frame, which correctly means "do not move
 * the camera at all".
 */
export function maxZoomFor(img: SourceImage, canvas: { width: number; height: number }): number {
  // Scale needed just to cover the canvas. Above 1 the image is already soft.
  const fill = Math.max(canvas.width / img.width, canvas.height / img.height);
  if (fill >= 1) return 1;
  return Math.min(3, 1 / fill);
}

/**
 * The most a pan may travel without pushing the safe area out of shot.
 *
 * The constraint is on where the SUBJECT ends up in the output, not on what the
 * crop window contains. The viewer's container cover-crops whatever we render
 * and keeps only its central (1 - 2·inset) box, so a subject that drifts past
 * that box is cut off no matter how much source was available.
 *
 * Derivation in normalised output units: the crop window travels
 * (1 - 1/Z)·amount across a source frame, and the crop is 1/Z wide, so the
 * content displaces by (Z - 1)·amount of an output width. The move is centred,
 * so the subject strays at most half that from the middle, and it must stay
 * inside (0.5 - inset).
 *
 *     (Z - 1)·amount / 2  ≤  0.5 - inset      ⇒      amount ≤ (1 - 2·inset)/(Z - 1)
 *
 * The consequence is worth stating because it is the opposite of the intuition
 * that led here: a gentle push displaces almost nothing, so at the zooms this
 * planner actually uses (~1.1-1.3) nearly any pan is safe even under heavy
 * cropping. The limit only bites at high zoom, where a full-range pan really
 * does sweep the subject off the edge.
 */
export function maxPanAmount(zoom: number, inset: number): number {
  // At zoom 1 the crop fills the frame and there is nowhere to travel at all.
  if (zoom <= 1 + 1e-6) return 0;
  const safeHalf = 0.5 - Math.max(0, Math.min(0.49, inset));
  if (safeHalf <= 0) return 0;
  return Math.max(0, Math.min(1, (safeHalf * 2) / (zoom - 1)));
}

/** Per-image durations. */
function durations(input: PhotoStoryInput): number[] {
  const n = input.images.length;
  if (input.timing.kind === "fixed") {
    return Array.from({ length: n }, () => input.timing.kind === "fixed" ? input.timing.secondsPerImage : 0);
  }
  const beats = input.timing.beats;
  // A missing or degenerate beat reuses the previous duration rather than
  // throwing: a planner that refuses to plan is worse than one that degrades
  // predictably, and a caller with more images than beats is a common mistake.
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const b = beats[i];
    const span = b && b.end > b.start ? b.end - b.start : undefined;
    out.push(span !== undefined ? Number(span.toFixed(3)) : out[out.length - 1] ?? 3);
  }
  return out;
}

/**
 * Chooses this shot's move, given what the previous shot did.
 *
 * The one rule that matters most: never repeat the previous direction. A run of
 * identical moves is the loudest tell that a script assembled the edit, and it
 * was exactly what the first render looked like when every push was
 * dead-centre and only in/out alternated.
 */
function chooseMove(
  prev: ShotPlan | undefined,
  headroom: number,
  inset: number,
  rand: () => number
): Pick<ShotPlan, "fromScale" | "toScale" | "direction" | "pan" | "panAmount" | "note"> {
  // No headroom: hold the frame still rather than upscale into mush. A static
  // shot among moving ones reads as deliberate; a soft one reads as broken.
  if (headroom <= 1.02) {
    return {
      fromScale: 1, toScale: 1, direction: "in", pan: "none", panAmount: 0,
      note: "held static — the source is too small to push without softening",
    };
  }

  // A pan needs somewhere to travel, so it starts already pushed in. The floor
  // is 1.12; the rest of the headroom becomes the move.
  const base = Math.min(1.12, 1 + (headroom - 1) * 0.4);
  const span = Math.min(0.16, (headroom - base) * 0.35);
  const direction: "in" | "out" = prev?.direction === "in" ? "out" : "in";
  const fromScale = Number(base.toFixed(4));
  const toScale = Number((base + Math.max(0.04, span)).toFixed(4));

  // Alternate the axis, then pick a side that is not the previous side.
  const useHorizontal = prev ? !HORIZONTAL.includes(prev.pan as any) : rand() < 0.5;
  const axis = useHorizontal ? HORIZONTAL : VERTICAL;
  const candidates = axis.filter((d) => d !== prev?.pan);
  const pan = candidates[Math.floor(rand() * candidates.length)] ?? axis[0];

  const cap = maxPanAmount(fromScale, inset);
  const panAmount = Number(Math.min(0.45, cap).toFixed(3));

  return {
    fromScale,
    toScale,
    direction,
    pan: panAmount <= 0.01 ? "none" : pan,
    panAmount,
    note:
      panAmount <= 0.01
        ? `pushing ${direction} only — a pan would cross the ${(inset * 100).toFixed(0)}% safe area`
        : `pushing ${direction} while drifting ${pan}`,
  };
}

/**
 * How a photograph fills a frame it does not match.
 *
 * blur-pad whenever the aspect ratios differ meaningfully. A cover crop on a
 * portrait photograph placed in a landscape frame removes the top and bottom of
 * whatever is in it, which for a photograph of a person means their head.
 */
export function chooseFit(
  img: SourceImage,
  canvas: { width: number; height: number }
): "cover" | "contain" | "blur-pad" {
  const src = img.width / img.height;
  const dst = canvas.width / canvas.height;
  const ratio = src > dst ? src / dst : dst / src;
  return ratio < 1.15 ? "cover" : "blur-pad";
}

export function buildPhotoStory(input: PhotoStoryInput): PhotoStoryPlan {
  const warnings: string[] = [];
  const rand = rng(input.seed ?? 1);
  const durs = durations(input);
  const shots: ShotPlan[] = [];

  input.images.forEach((img, i) => {
    const headroom = maxZoomFor(img, input.canvas);
    if (headroom <= 1.02) {
      warnings.push(
        `${img.path}: ${img.width}x${img.height} is too small for a ${input.canvas.width}x${input.canvas.height} frame — held static`
      );
    }
    const move = chooseMove(shots[i - 1], headroom, input.safeAreaInset, rand);
    shots.push({
      segmentId: `ps_${i}`,
      path: img.path,
      durationSeconds: durs[i],
      fit: chooseFit(img, input.canvas),
      ...move,
    });
  });

  // A seamless loop needs its last frame to equal its first. The only honest
  // way to get that in a linear file is to end on the opening image again,
  // running its move in reverse so it lands exactly where the film began, and
  // crossfading into it. It costs one extra segment, which is the price of the
  // loop not visibly jumping every few seconds.
  if (input.loop === "seamless" && shots.length > 0) {
    const first = shots[0];
    shots.push({
      ...first,
      segmentId: `ps_loop`,
      durationSeconds: Math.min(first.durationSeconds, 1.5),
      fromScale: first.toScale,
      toScale: first.fromScale,
      direction: first.direction === "in" ? "out" : "in",
      note: "loop closer — reverses the opening move so the last frame matches the first",
    });
  }

  // ── Ops ───────────────────────────────────────────────────────────────────
  const ops: Op[] = [];
  shots.forEach((s, i) => {
    ops.push({
      op: "insert",
      after: i === 0 ? null : shots[i - 1].segmentId,
      segment: {
        id: s.segmentId,
        kind: "image",
        srcPath: s.path,
        durationSeconds: s.durationSeconds,
        fit: s.fit,
        audioOffset: 0,
      },
    });
    ops.push({
      op: "addEffect",
      effect: {
        target: s.segmentId,
        type: "ken_burns",
        at: 0,
        duration: s.durationSeconds,
        params: {
          fromScale: s.fromScale,
          toScale: s.toScale,
          direction: s.direction,
          pan: s.pan,
          panAmount: s.panAmount,
        },
      },
    });
  });

  // Transitions. Cuts by default — a dissolve on every seam is the other way to
  // look machine-made, and a cut is what an editor uses unless there is a
  // reason not to. A dissolve marks a genuine gap: for narration timing that is
  // a pause between beats, and for the loop closer it is what hides the seam.
  for (let i = 0; i < shots.length - 1; i++) {
    const gap = gapAfter(input, i);
    const isLoopCloser = input.loop === "seamless" && i === shots.length - 2;
    const blend = Math.min(0.5, 0.4 * Math.min(shots[i].durationSeconds, shots[i + 1].durationSeconds));
    if ((isLoopCloser || gap > 0.35) && blend > 0.05) {
      ops.push({ op: "setTransition", from: shots[i].segmentId, type: "dissolve", duration: Number(blend.toFixed(3)) });
    }
  }

  const overlap = ops
    .filter((o): o is Extract<Op, { op: "setTransition" }> => o.op === "setTransition")
    .reduce((sum, o) => sum + (o.type === "cut" ? 0 : o.duration ?? 0), 0);

  return {
    ops,
    shots,
    warnings,
    totalSeconds: Number((shots.reduce((s, x) => s + x.durationSeconds, 0) - overlap).toFixed(3)),
  };
}

/**
 * Silence between the end of beat i and the start of beat i+1.
 *
 * A pause in the narration is where the edit is allowed to breathe, and it is
 * the only signal available here about whether a seam is a hard change of
 * subject or a continuation. Fixed timing has no such signal, so it gets cuts.
 */
function gapAfter(input: PhotoStoryInput, i: number): number {
  if (input.timing.kind !== "narration") return 0;
  const here = input.timing.beats[i];
  const next = input.timing.beats[i + 1];
  if (!here || !next) return 0;
  return Math.max(0, next.start - here.end);
}

// ─────────────────────────────────────────────────────────────────────────────
// Turning a script's visual beat into something a stock library can search.
//
// The scriptwriter's `visual.asset` is an asset LABEL, not a query. Real values
// observed from a live draft: "data_graph_f&b_spike", "gpu_cloud_network_animation",
// "gaming_cafe_storefront_overlay". Fed to Pexels raw they half-work by accident,
// because the API tokenises on punctuation — but "overlay", "animation" and
// "spike" are production vocabulary, not things a photograph can show, and they
// drag the search away from the subject.
// ─────────────────────────────────────────────────────────────────────────────

/** Words describing how a shot is MADE rather than what it shows. */
const PRODUCTION_WORDS = new Set([
  "overlay", "animation", "animated", "graphic", "graphics", "ui", "hud", "lower",
  "third", "transition", "cut", "shot", "closeup", "close", "up", "wide", "zoom",
  "pan", "montage", "broll", "b", "roll", "insert", "cutaway", "titlecard", "title",
  "card", "screen", "screenshot", "mockup", "render", "vfx", "fx", "text", "caption",
]);

/**
 * A natural-language search phrase for one scene.
 *
 * Returns null when nothing usable survives — a host-reaction beat, or a label
 * made entirely of production vocabulary. Null means "this scene has no
 * photographable subject", which is a routing answer, not a failure: the caller
 * sends it to generation rather than searching for a word salad.
 */
export function sceneKeyword(
  visualAsset: string | undefined,
  visualAction: string | undefined,
  hostNames: string[] = []
): string | null {
  const hosts = new Set(hostNames.filter(Boolean).map((h) => h.toLowerCase()));

  const clean = (raw: string): string[] =>
    raw
      .replace(/[_\-/]+/g, " ")
      .replace(/[^\p{L}\p{N}\s&]/gu, " ")
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 1 && !PRODUCTION_WORDS.has(w) && !hosts.has(w));

  // The label first — it is the shortest, most concrete statement of subject.
  let words = clean(visualAsset ?? "");

  // A label that was ONLY a host reaction or only production vocabulary leaves
  // nothing. Fall back to the prose description, which usually still names
  // something real.
  if (words.length === 0) words = clean(visualAction ?? "").slice(0, 4);
  if (words.length === 0) return null;

  // Stock search degrades with length; three or four concrete words is the
  // sweet spot and matches what the keyword extractor already aims for.
  return words.slice(0, 4).join(" ");
}
