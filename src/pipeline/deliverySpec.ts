import type { CanvasSize } from "./styleSpec";

// Single source of truth for "what file is this draft actually going to become."
//
// This is the fourth axis, and it is deliberately independent of the other
// three. `styleType` is the RENDERING TECHNIQUE (whiteboard, typography...),
// `canvasSize` is the SHAPE, `platform` is the PACING. None of them says
// whether the result is a narrated MP4 or a silent looping WebM.
//
// The one rule worth stating loudly: a delivery format must never become a
// fifth styleType. Conflate the two and the codebase owes itself a
// whiteboard-gif, a typography-gif, a stock-footage-gif and a photo-story-gif,
// forever. Keeping them orthogonal means N + M entries instead of N × M.
//
// Read by the dashboard (which target to offer), the scriptwriter (whether to
// write spoken lines at all) and the renderer (which encoder to run).

export type Container = "mp4" | "webm" | "gif";
export type LoopMode = false | "seamless";

/**
 * What decides how long each item stays on screen.
 *
 * Until now this was implicit and there was exactly one answer: the narration
 * MP3's own length. The renderer literally probes the audio file to know how
 * long to draw for. Remove narration and the pipeline has no idea how long
 * anything lasts — which is why a silent loop is not a checkbox on the
 * renderer but a different clock over the same timeline.
 */
export type TimingSource = "narration" | "fixed" | "beat";

export interface DeliveryTarget {
  container: Container;
  /**
   * Whether this deliverable has narration. FALSE DOES NOT MEAN MUTED — it
   * means no narration is generated at all, the voice step is skipped, and the
   * scriptwriter produces a visual-only script. This is the consequential
   * field on the whole object.
   */
  audio: boolean;
  loop: LoopMode;
  canvas: CanvasSize;
  timingSource: TimingSource;
  /** Seconds per item when timingSource is "fixed". Ignored otherwise. */
  fixedSecondsPerItem?: number;
  /**
   * Render dimensions. Deliberately allowed to exceed the canvas: a loop that
   * will be dropped into an unknown-sized box on a web page is cover-cropped by
   * CSS at display time, so it is rendered oversized with a centre-safe
   * composition rather than at one exact size that only fits one box.
   */
  master: { width: number; height: number };
  /**
   * Fraction of the frame that must hold everything important, as an inset on
   * each edge. A page can crop a background loop to any aspect ratio, so
   * anything outside this can and will be cut off. Consumed by the photo-story
   * planner: no camera move may push its subject outside it.
   */
  safeAreaInset: number;
}

export type DeliveryPresetId = "short_video" | "fullscreen_video" | "silent_loop";

export interface DeliveryPreset {
  id: DeliveryPresetId;
  label: string;
  /** One line shown next to the choice in the dashboard. */
  blurb: string;
  target: DeliveryTarget;
}

export const DELIVERY_PRESETS: Record<DeliveryPresetId, DeliveryPreset> = {
  short_video: {
    id: "short_video",
    label: "Short video",
    blurb: "Vertical, narrated, for Reels / Shorts / TikTok.",
    target: {
      container: "mp4",
      audio: true,
      loop: false,
      canvas: "9:16",
      timingSource: "narration",
      master: { width: 1080, height: 1920 },
      // A narrated short is watched in the frame it was authored for, so the
      // safe area only has to clear platform chrome, not an unknown crop.
      safeAreaInset: 0.06,
    },
  },
  fullscreen_video: {
    id: "fullscreen_video",
    label: "Full-screen video",
    blurb: "Landscape, narrated, for a site hero or YouTube.",
    target: {
      container: "mp4",
      audio: true,
      loop: false,
      canvas: "16:9",
      timingSource: "narration",
      master: { width: 1920, height: 1080 },
      safeAreaInset: 0.06,
    },
  },
  silent_loop: {
    id: "silent_loop",
    label: "Silent loop",
    blurb: "No narration. Loops seamlessly as a website background.",
    target: {
      container: "webm",
      audio: false,
      loop: "seamless",
      canvas: "16:9",
      timingSource: "fixed",
      fixedSecondsPerItem: 3,
      master: { width: 1920, height: 1080 },
      // A background loop gets cover-cropped to whatever box it lands in, at an
      // aspect ratio nobody knows at render time. A much bigger inset is the
      // price of surviving that crop.
      safeAreaInset: 0.18,
    },
  },
};

export const DEFAULT_DELIVERY_PRESET: DeliveryPresetId = "short_video";

const VALID_PRESETS = Object.keys(DELIVERY_PRESETS) as DeliveryPresetId[];

/** Unknown/legacy/missing → the narrated short, matching resolvePlatform(). */
export function resolveDeliveryPreset(v: unknown): DeliveryPresetId {
  return VALID_PRESETS.includes(v as DeliveryPresetId)
    ? (v as DeliveryPresetId)
    : DEFAULT_DELIVERY_PRESET;
}

/**
 * The delivery target for a draft. Every existing draft predates this field and
 * gets the narrated short — which is exactly what it already was, so nothing
 * that renders today changes behaviour.
 */
export function getDeliveryTarget(v?: unknown): DeliveryTarget {
  return DELIVERY_PRESETS[resolveDeliveryPreset(v)].target;
}

/**
 * Whether this draft needs the voice pipeline at all. The dashboard uses it to
 * skip the voice step, and render preflight uses it to stop demanding an audio
 * file that was never going to exist.
 */
export function needsNarration(v?: unknown): boolean {
  return getDeliveryTarget(v).audio;
}

/**
 * How long a single item is on screen, in seconds.
 *
 * `narration` returns null: the caller must supply the measured audio length,
 * and returning null rather than a plausible-looking default is deliberate —
 * a silent fallback here would desync every downstream timecode while looking
 * perfectly reasonable in the timeline.
 */
export function itemDuration(target: DeliveryTarget): number | null {
  if (target.timingSource === "narration") return null;
  if (target.timingSource === "fixed") return target.fixedSecondsPerItem ?? 3;
  throw new Error(`timingSource '${target.timingSource}' is declared but not implemented`);
}

/**
 * Prompt block spliced into scriptWriter for a narration-free delivery, in the
 * same spirit as StyleSpec.promptGuidance(). Without this the model keeps
 * writing dialogue for hosts nobody will hear.
 */
export function scriptGuidance(target: DeliveryTarget): string {
  if (target.audio) return "";
  const secs = itemDuration(target) ?? 3;
  return `THIS VIDEO HAS NO NARRATION. Nobody speaks and there is no voiceover.
Write a VISUAL script only: for each scene give the on-screen text and the
visual intent. Do not write spoken lines, host dialogue, or anything phrased to
be read aloud.
- On-screen text carries the whole message. Keep it to a few words per scene —
  it must be readable in roughly ${secs} seconds without pausing.
- Each scene stands alone. A viewer joins a loop mid-way, so nothing may depend
  on having seen the scene before it.
- No spoken-word devices: no "let me explain", no questions to the viewer, no
  call-and-response between hosts.${
    target.loop === "seamless"
      ? `\n- This LOOPS forever. The last scene must lead naturally back into the first,
  and there is no sign-off, outro or call to action.`
      : ""
  }`;
}
