import type { CanvasSize, QualityPreset } from "../pipeline/styleSpec";

export interface RenderPreset {
  width: number;
  height: number;
  ffmpegPreset: string;
  crf: number;
  /** Canonical output framerate. Every chunk joining a concat must share it. */
  fps: number;
}

// width/height/ffmpeg encode settings per (canvas size, quality preset)
// combination. The 9:16/hq entry intentionally matches the values this file
// hardcoded before render options were wired up, so any caller that omits a
// preset (the legacy CLI pipeline, mock mode) keeps identical output.
const RENDER_PRESETS: Record<CanvasSize, Record<QualityPreset, RenderPreset>> = {
  "9:16": {
    fast: { width: 720, height: 1280, ffmpegPreset: "veryfast", crf: 28, fps: 30 },
    hq:   { width: 1080, height: 1920, ffmpegPreset: "fast", crf: 23, fps: 30 },
  },
  "16:9": {
    fast: { width: 1280, height: 720, ffmpegPreset: "veryfast", crf: 28, fps: 30 },
    hq:   { width: 1920, height: 1080, ffmpegPreset: "fast", crf: 23, fps: 30 },
  },
};

export const DEFAULT_RENDER_PRESET: RenderPreset = RENDER_PRESETS["9:16"].hq;

/**
 * Whether a chunk must be rendered on the frame-locked path.
 *
 * Compositing a source clip REQUIRES it. The legacy recordVideo path captures
 * the page as it plays and never seeks the <video>, so the clip stays pinned on
 * its first frame while the overlays animate correctly over the top. That looks
 * like a real edit and passes duration and size checks, which is exactly why it
 * has to be decided here rather than left to an env var someone forgets to set.
 *
 * Default is now ON. recordVideo captures at whatever rate it manages (measured
 * at 25fps for a 30fps request) and starts the clock at page load rather than at
 * `canplaythrough`, which is the audio/video drift at its root. Frame-lock is
 * deterministic, faster than real time, and verified byte-identical across runs
 * on all three stages. `STAGE_FRAME_LOCK=0` reinstates the old path for a
 * side-by-side comparison; it is scheduled for removal.
 */
export function shouldFrameLock(opts: { envFlag?: string; hasSourceComposite: boolean }): boolean {
  return opts.envFlag !== "0" || opts.hasSourceComposite;
}

export function resolveRenderPreset(size?: CanvasSize, preset?: QualityPreset): RenderPreset {
  return RENDER_PRESETS[size ?? "9:16"]?.[preset ?? "hq"] ?? DEFAULT_RENDER_PRESET;
}
