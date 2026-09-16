import fs from "fs";
import path from "path";
import { spawnFfmpeg } from "../core/ffmpeg";
import type { ImageSegment, SourceSegment } from "../pipeline/timeline";
import type { RenderPresetKey } from "../pipeline/timelineCompiler";
import { exifTransposeFilter, probeMedia } from "./mediaProbe";
import { buildAss, captionStyleFor } from "../pipeline/captions";
import { getEffectDef, type EffectCtx } from "../pipeline/effects/registry";

// ─────────────────────────────────────────────────────────────────────────────
// Source-segment extraction + the normalization pass.
//
// The concat demuxer's stream-copy fast path only works when every input shares
// a codec, profile, resolution, framerate, pixel format, timebase and audio
// layout. Chunks we render ourselves satisfy that by construction — they all
// come out of the same encoder call. An uploaded clip does not: it arrives with
// whatever the camera or the exporter produced. Concatenating the two without
// normalizing is how you get a file that plays for three seconds and then falls
// apart.
//
// So every source slice is re-encoded to one canonical spec here. It is not
// free, but it is the price of admission for mixing imported footage with
// generated scenes at all.
// ─────────────────────────────────────────────────────────────────────────────

/** Canonical audio spec. Anything joining the concat graph must match this. */
const AUDIO_RATE = 44100;
const AUDIO_CHANNELS = 2;
const AUDIO_BITRATE = "192k";

/**
 * Scale-and-pad to the target frame without distorting the source: fit inside
 * the box preserving aspect, then letterbox the remainder. "Cover" (crop to
 * fill) is the other reasonable choice — it avoids bars but throws away picture,
 * which is the wrong default for footage a user deliberately handed us.
 */
function buildVideoFilter(preset: RenderPresetKey): string {
  const { width: w, height: h, fps } = preset;
  return [
    `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
    "setsar=1",
    `fps=${fps}`,
    "format=yuv420p",
  ].join(",");
}

export interface ExtractOptions {
  segment: SourceSegment;
  outputPath: string;
  preset: RenderPresetKey;
  signal?: AbortSignal;
}

/**
 * Extracts [inPoint, outPoint) from a source file and normalizes it.
 *
 * `-ss` is placed BEFORE `-i` so ffmpeg seeks by keyframe index rather than
 * decoding from zero — the difference between instant and minutes on a long
 * recording. Because that seek lands on the nearest keyframe rather than the
 * exact frame, the segment is then re-encoded (not copied), which restores
 * frame accuracy at the cut.
 */
export async function extractSourceSegment(opts: ExtractOptions): Promise<void> {
  const { segment, outputPath, preset, signal } = opts;
  const srcPath = path.resolve(segment.srcPath);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`source segment file not found: ${srcPath}`);
  }
  const duration = segment.outPoint - segment.inPoint;
  if (duration <= 0) {
    throw new Error(`source segment '${segment.id}' has non-positive duration (${duration}s)`);
  }

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Whether the source carries audio decides the whole graph: a concat where
  // some inputs have an audio stream and others do not desynchronises
  // everything after the gap, so a silent clip gets a generated silent track.
  const hasAudio = probeMedia(srcPath).hasAudio;

  const args: string[] = [
    "-y",
    // -ss before -i: keyframe seek, which is the difference between instant and
    // decoding from zero on a long recording.
    "-ss", segment.inPoint.toFixed(3),
    "-t", duration.toFixed(3),
    "-i", srcPath,
  ];

  // Every INPUT must be declared before any output option, or ffmpeg reads the
  // output flags as belonging to the input that follows them and aborts.
  if (!hasAudio) {
    args.push("-f", "lavfi", "-t", duration.toFixed(3), "-i", `anullsrc=r=${AUDIO_RATE}:cl=stereo`);
  }

  args.push(
    "-vf", buildVideoFilter(preset),
    "-c:v", "libx264",
    "-preset", preset.ffmpegPreset,
    "-crf", String(preset.crf),
    "-c:a", "aac",
    "-b:a", AUDIO_BITRATE,
    "-ar", String(AUDIO_RATE),
    "-ac", String(AUDIO_CHANNELS),
    "-map", "0:v:0",
    "-map", hasAudio ? "0:a:0" : "1:a:0",
    "-shortest",
    outputPath
  );

  await spawnFfmpeg(args, signal);

  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error(`source segment '${segment.id}' produced an empty chunk`);
  }
}

/**
 * How a still fills a frame it does not match.
 *
 * `blur-pad` is the default because portrait photos on a landscape canvas are
 * the common case, and the alternatives are both worse there: `cover` crops to
 * fill and decapitates people, `contain` leaves flat black bars over most of
 * the frame. A blurred, darkened copy of the photo itself fills the gap without
 * inventing content or discarding any.
 */
export function buildImageFilter(
  fit: ImageSegment["fit"],
  preset: RenderPresetKey,
  exifOrientation = 1
): string {
  const { width: w, height: h, fps } = preset;
  const tail = ["setsar=1", `fps=${fps}`, "format=yuv420p"].join(",");
  // Must come FIRST. Every scale/crop below reasons about the frame's width and
  // height, and an un-rotated portrait photo reports them the wrong way round.
  const rotate = exifTransposeFilter(exifOrientation);
  const head = rotate ? `${rotate},` : "";

  if (fit === "cover") {
    return head + [
      `scale=${w}:${h}:force_original_aspect_ratio=increase`,
      `crop=${w}:${h}`,
      tail,
    ].join(",");
  }
  if (fit === "contain") {
    return head + [
      `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
      tail,
    ].join(",");
  }
  // blur-pad: one split, one branch blown up and blurred as the backdrop, the
  // other fitted whole on top of it.
  return (
    head +
    `split=2[bg][fg];` +
    `[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},` +
    `boxblur=luma_radius=40:luma_power=2,eq=brightness=-0.12[bgb];` +
    `[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease[fgs];` +
    `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,${tail}`
  );
}

/**
 * A copy of a still just large enough to cover the output frame, upright.
 *
 * `-loop 1` decodes and scales the input again for EVERY frame, so a full-size
 * stock photo (5304x8000 is routine from Pexels) cost 38.8s to encode a 6s
 * shot. Shrinking it once first took the same shot to 3.1s. Cover-sized, so no
 * fit mode ever has to upscale it; the EXIF rotation is baked in, so the copy's
 * orientation is 1. Returns null when the source is already close to size.
 */
async function shrinkStill(
  srcPath: string,
  info: { width: number; height: number; exifOrientation: number },
  preset: RenderPresetKey,
  outputPath: string,
  signal?: AbortSignal
): Promise<string | null> {
  // EXIF orientations 5-8 are quarter turns: the upright image is h x w.
  const quarterTurn = info.exifOrientation >= 5 && info.exifOrientation <= 8;
  const w = quarterTurn ? info.height : info.width;
  const h = quarterTurn ? info.width : info.height;
  if (!(w > 0 && h > 0)) return null;
  const scale = Math.max(preset.width / w, preset.height / h);
  if (scale >= 0.75) return null;

  const even = (n: number) => Math.max(2, Math.ceil(n / 2) * 2);
  const rotate = exifTransposeFilter(info.exifOrientation);
  const filter = [rotate, `scale=${even(w * scale)}:${even(h * scale)}`].filter(Boolean).join(",");
  const target = `${outputPath}.still.jpg`;
  await spawnFfmpeg(["-y", "-i", srcPath, "-vf", filter, "-frames:v", "1", "-q:v", "2", target], signal);
  return fs.existsSync(target) && fs.statSync(target).size > 0 ? target : null;
}

export interface RenderImageOptions {
  segment: ImageSegment;
  outputPath: string;
  preset: RenderPresetKey;
  signal?: AbortSignal;
  /**
   * ffmpeg-lane effects to apply in the same encode (a photo story's camera
   * move and grade). Rendering the still and then re-encoding it with the move
   * cost 17.8s per 6s shot; one pass costs 4.4s.
   */
  effects?: FfmpegEffect[];
}

// A still compresses easily, so the slower presets buy almost nothing visible
// here; veryfast halved the one-pass encode against fast (4.4s vs 8.2s a shot).
const STILL_X264_PRESET = "veryfast";

/**
 * Turns a still into a chunk of the canonical spec.
 *
 * Every chunk gets an audio track — the segment's narration when it has one, a
 * generated silent track when it does not. Never no track at all: a concat
 * where some inputs carry audio and others do not desynchronises everything
 * after the gap, the same trap extractSourceSegment guards against.
 */
export async function renderImageSegment(opts: RenderImageOptions): Promise<void> {
  const { segment, outputPath, preset, signal } = opts;
  const srcPath = path.resolve(segment.srcPath);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`image segment file not found: ${srcPath}`);
  }
  const duration = segment.durationSeconds;
  if (duration <= 0) {
    throw new Error(`image segment '${segment.id}' has non-positive duration (${duration}s)`);
  }

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Burned-in caption, when the segment carries one. Written next to the chunk
  // and removed afterwards: it is derived from the segment, so keeping it would
  // be a second copy of the same truth that could drift from it.
  let assPath: string | null = null;
  const caption = segment.caption;
  if (caption && caption.text.trim()) {
    const ass = buildAss(caption, duration, captionStyleFor(preset.width, preset.height));
    if (ass) {
      assPath = `${outputPath}.ass`;
      fs.writeFileSync(assPath, ass, "utf8");
    }
  }

  // Real narration when the shot has any, silence when it does not. `apad`
  // matters: a clip a shade shorter than the segment would otherwise end the
  // whole chunk early, because -shortest bounds on the shortest stream.
  const narrationFile =
    segment.audioPath && fs.existsSync(path.resolve(segment.audioPath))
      ? path.resolve(segment.audioPath)
      : null;
  const narrationInput = narrationFile
    ? ["-i", narrationFile]
    : ["-f", "lavfi", "-t", duration.toFixed(3), "-i", `anullsrc=r=${AUDIO_RATE}:cl=stereo`];

  const info = probeMedia(srcPath);
  const shrunkPath = await shrinkStill(srcPath, info, preset, outputPath, signal);
  const stillPath = shrunkPath ?? srcPath;
  let videoFilter = buildImageFilter(segment.fit, preset, shrunkPath ? 1 : info.exifOrientation);
  if (assPath) {
    // Escaped for the FILTERGRAPH, not for the shell. Inside a filter argument a
    // Windows backslash and a drive colon both parse as syntax, so an un-escaped
    // absolute path silently becomes an unparseable filter rather than a missing
    // file — which is the harder failure to read.
    const escaped = assPath
      .split("\\").join("/")
      .split(":").join("\\:")
      .split("'").join("\\'");
    videoFilter += `,subtitles='${escaped}'`;
  }
  const effectChain = ffmpegEffectFragments(opts.effects ?? [], preset, duration);
  if (effectChain.length > 0) videoFilter += `,${effectChain.join(",")}`;

  const args: string[] = [
    "-y",
    // -loop 1 turns the still into an endless video stream; -t bounds it. Both
    // belong to the INPUT, so they precede -i.
    "-loop", "1",
    "-t", duration.toFixed(3),
    "-i", stillPath,
    ...narrationInput,
    "-vf", videoFilter,
    "-c:v", "libx264",
    "-preset", STILL_X264_PRESET,
    "-crf", String(preset.crf),
    "-c:a", "aac",
    "-b:a", AUDIO_BITRATE,
    "-ar", String(AUDIO_RATE),
    "-ac", String(AUDIO_CHANNELS),
    ...(narrationFile ? ["-af", "apad"] : []),
    "-map", "0:v:0",
    "-map", "1:a:0",
    "-shortest",
    outputPath,
  ];

  try {
    await spawnFfmpeg(args, signal);
  } finally {
    if (assPath) { try { fs.unlinkSync(assPath); } catch { /* scratch */ } }
    if (shrunkPath) { try { fs.unlinkSync(shrunkPath); } catch { /* scratch */ } }
  }

  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error(`image segment '${segment.id}' produced an empty chunk`);
  }
}

/**
 * Re-encodes an already-rendered chunk to the canonical spec. Needed when a
 * timeline mixes generated and source segments: the generated chunks were
 * encoded for their own stage and may differ in framerate or SAR from the
 * normalized source slices.
 *
 * Skipped entirely for all-generated timelines, so the common case keeps the
 * cheap stream-copy concat it has today with zero extra encode cost.
 */
export async function normalizeChunk(
  inputPath: string,
  outputPath: string,
  preset: RenderPresetKey,
  signal?: AbortSignal
): Promise<void> {
  const args = [
    "-y",
    "-i", path.resolve(inputPath),
    "-vf", buildVideoFilter(preset),
    "-c:v", "libx264",
    "-preset", preset.ffmpegPreset,
    "-crf", String(preset.crf),
    "-c:a", "aac",
    "-b:a", AUDIO_BITRATE,
    "-ar", String(AUDIO_RATE),
    "-ac", String(AUDIO_CHANNELS),
    outputPath,
  ];
  await spawnFfmpeg(args, signal);
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error(`normalization produced an empty chunk for ${inputPath}`);
  }
}

export { buildVideoFilter };


/**
 * Applies the ffmpeg-lane effects for one chunk, as a single filter pass.
 *
 * This runs OVER an already-rendered chunk rather than as part of rendering it,
 * which is what makes colour and camera tweaks cheap: the expensive stage render
 * stays cached and only this pass is redone.
 *
 * Filters are ordered by the registry's zIndex so stacking is deterministic
 * rather than dependent on the order effects happened to be added.
 */
type FfmpegEffect = { type: string; at: number; duration?: number; params: Record<string, unknown>; z?: number };

/** The ffmpeg filter fragments for a segment's effects, in stacking order. */
export function ffmpegEffectFragments(
  effects: FfmpegEffect[],
  preset: RenderPresetKey,
  segmentDurationSeconds: number
): string[] {
  const fragments: string[] = [];
  for (const eff of [...effects].sort((a, b) => (a.z ?? 0) - (b.z ?? 0))) {
    const d = getEffectDef(eff.type);
    if (!d?.ffmpeg) continue; // registry rejects these on the way in; belt and braces
    const ctx: EffectCtx = {
      width: preset.width,
      height: preset.height,
      fps: preset.fps,
      segmentDuration: segmentDurationSeconds,
      at: eff.at,
      duration: eff.duration ?? d.defaultDuration,
    };
    fragments.push(d.ffmpeg(eff.params as never, ctx));
  }
  return fragments;
}

export async function applyFfmpegEffects(
  inputPath: string,
  outputPath: string,
  effects: Array<{ type: string; at: number; duration?: number; params: Record<string, unknown>; z?: number }>,
  preset: RenderPresetKey,
  segmentDurationSeconds: number,
  signal?: AbortSignal
): Promise<void> {
  const fragments = ffmpegEffectFragments(effects, preset, segmentDurationSeconds);

  if (fragments.length === 0) {
    fs.copyFileSync(path.resolve(inputPath), path.resolve(outputPath));
    return;
  }

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  await spawnFfmpeg([
    "-y", "-i", path.resolve(inputPath),
    "-vf", fragments.join(","),
    "-c:v", "libx264",
    "-preset", preset.ffmpegPreset,
    "-crf", String(preset.crf),
    "-pix_fmt", "yuv420p",
    // Audio is untouched by every visual effect in the registry.
    "-c:a", "copy",
    outputPath,
  ], signal);

  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error(`effect pass produced an empty chunk for ${inputPath}`);
  }
}
