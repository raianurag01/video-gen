import fs from "fs";
import path from "path";
import { assertChunkOutput, spawnFfmpeg, probeMediaDuration as probeDuration } from "../core/ffmpeg";

// Final master pass: mixes a composed instrumental UNDER the video's narration
// like a human editor — the music ducks when the voice speaks (sidechain
// compression keyed by the narration), is EQ-carved out of the voice band,
// mastered to broadcast loudness (~-14 LUFS), and faded in/out. Video is
// stream-copied; only the audio is re-encoded. Writes to a temp file then
// renames over the input, so the final path is unchanged for callers.
/** Music level, in dB relative to the default bed. */
export const MUSIC_GAIN_RANGE = { min: -12, max: 6, default: 0 };

/**
 * How the bed's level is set: measured, not fixed.
 *
 * The voice track and the music stem (after the voice-band EQ below) are each
 * measured for integrated loudness with ebur128, and the bed gain is whatever
 * puts the music BED_BELOW_VOICE_DB under the voice. The user's gain
 * (MUSIC_GAIN_RANGE) is applied on top of that, so its ceiling still means
 * "at most 6 dB louder than the default balance", whatever the stem's level.
 *
 * A fixed multiplier cannot do this, because stems arrive at very different
 * levels. The old fixed 0.06 was tuned on one stem; on the first live render
 * (stem -18.7 LUFS, voice -15.2 LUFS) it left the bed at -45.5 LUFS, about
 * 30 dB under the voice and inaudible in the gaps between lines.
 *
 * Speech over music wants the bed roughly 12-18 dB down; 15 is the middle.
 */
export const BED_BELOW_VOICE_DB = 15;

/** How far the measured correction may move a stem, so a near-silent one is not boosted into noise. */
const AUTO_GAIN_RANGE_DB = { min: -40, max: 20 };

/**
 * Used only when a measurement fails: the old fixed bed, as a linear multiplier.
 * A slightly-off bed beats a failed render.
 */
export const MUSIC_BED = 0.06;

/** The music EQ: carves the voice band's edges out of the score. Measured as it is mixed. */
const MUSIC_EQ = "aformat=channel_layouts=stereo,highpass=f=200,lowpass=f=9000";

export interface MixLevels {
  /** Integrated loudness of the narration, LUFS. */
  voiceLufs: number;
  /** Integrated loudness of the music after MUSIC_EQ, LUFS. */
  musicLufs: number;
}

const clampDb = (v: number, r: { min: number; max: number }) => Math.max(r.min, Math.min(r.max, v));

/**
 * The bed gain in dB for measured levels and the user's offset, and where the
 * bed then sits under the voice. `clamped` means the stem could not be moved
 * far enough to hit the target.
 */
export function bedGainDb(levels: MixLevels, gainDb: number): { gainDb: number; bedBelowVoiceDb: number; clamped: boolean } {
  const wanted = levels.voiceLufs - BED_BELOW_VOICE_DB - levels.musicLufs;
  const auto = clampDb(wanted, AUTO_GAIN_RANGE_DB);
  const total = auto + clampDb(gainDb || 0, MUSIC_GAIN_RANGE);
  return {
    gainDb: Number(total.toFixed(2)),
    bedBelowVoiceDb: Number((levels.voiceLufs - (levels.musicLufs + total)).toFixed(1)),
    clamped: auto !== wanted,
  };
}

/** The bed as a linear multiplier: measured when levels are known, else the fixed fallback. */
export function musicVolumeFor(gainDb: number, levels?: MixLevels | null): number {
  if (levels) return Number(Math.pow(10, bedGainDb(levels, gainDb).gainDb / 20).toFixed(5));
  const clamped = clampDb(gainDb || 0, MUSIC_GAIN_RANGE);
  return Number((MUSIC_BED * Math.pow(10, clamped / 20)).toFixed(4));
}

/** Integrated loudness from ebur128 over `input`, or null if it fails or is silence. */
async function integratedLufs(input: string[], filter: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const stderr = await spawnFfmpeg(["-hide_banner", "-nostats", ...input, "-af", `${filter},ebur128`, "-f", "null", "-"], signal);
    const found = [...stderr.matchAll(/^\s*I:\s+(-?\d+(?:\.\d+)?) LUFS/gm)];
    const lufs = found.length ? Number(found[found.length - 1][1]) : NaN;
    return Number.isFinite(lufs) && lufs > -70 ? lufs : null;
  } catch {
    return null;
  }
}

/** Measures the narration and the EQ'd music as they enter the mix. Null if either fails. */
export async function measureMixLevels(videoPath: string, musicPath: string, durationSeconds: number, signal?: AbortSignal): Promise<MixLevels | null> {
  const voiceLufs = await integratedLufs(["-i", videoPath, "-map", "0:a:0"], "aformat=channel_layouts=stereo", signal);
  const musicLufs = await integratedLufs(
    ["-stream_loop", "-1", "-i", musicPath, "-t", String(durationSeconds)], MUSIC_EQ, signal);
  return voiceLufs !== null && musicLufs !== null ? { voiceLufs, musicLufs } : null;
}

/** What the master mix did, for the render's quality flags. */
export interface MixReport {
  method: "measured" | "fallback";
  levels: MixLevels | null;
  bedGainDb: number | null;
  /** Where the bed sits under the voice between lines, dB; null when unmeasured. */
  bedBelowVoiceDb: number | null;
  clamped: boolean;
}

/** Loudness statistics from loudnorm's analysis pass. */
interface LoudnessStats {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

const LOUDNESS_TARGET = "I=-14:TP=-1.5:LRA=11";

/**
 * Pass 1: run the mix through loudnorm in analysis mode and read the JSON it
 * prints to stderr. Decodes to null — no encoding, so it costs a decode of the
 * audio and nothing else.
 *
 * Returns null on any failure, in which case the caller falls back to the
 * single-pass filter. A slightly-off master beats a failed render.
 */
async function measureLoudness(
  videoPath: string,
  musicPath: string,
  premix: string,
  durationSeconds: number,
  signal?: AbortSignal
): Promise<LoudnessStats | null> {
  try {
    const stderr = await spawnFfmpeg([
      "-y",
      "-i", videoPath,
      "-stream_loop", "-1", "-i", musicPath,
      "-filter_complex", `${premix},loudnorm=${LOUDNESS_TARGET}:print_format=json[a]`,
      "-map", "[a]",
      "-t", String(durationSeconds),
      "-f", "null", "-",
    ], signal);

    // loudnorm prints its JSON as the LAST object in the stderr stream.
    const start = stderr.lastIndexOf("{");
    const end = stderr.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    const parsed = JSON.parse(stderr.slice(start, end + 1)) as LoudnessStats;
    return parsed.input_i !== undefined ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Pass 2's filter. With measurements, `linear=true` applies ONE constant gain
 * across the whole programme — transparent, no pumping. Without them this
 * degrades to the old single-pass behaviour rather than failing.
 */
function loudnormFilter(m: LoudnessStats | null): string {
  if (!m) return `loudnorm=${LOUDNESS_TARGET}`;
  return (
    `loudnorm=${LOUDNESS_TARGET}` +
    `:measured_I=${m.input_i}:measured_TP=${m.input_tp}` +
    `:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}` +
    `:offset=${m.target_offset}:linear=true:print_format=summary`
  );
}

export async function masterMixMusic(
  videoPath: string,
  musicPath: string,
  durationSeconds: number,
  signal?: AbortSignal,
  gainDb = 0
): Promise<MixReport> {
  const resolvedVideo = path.resolve(videoPath);
  const resolvedMusic = path.resolve(musicPath);
  if (!fs.existsSync(resolvedVideo)) throw new Error(`master mix: video not found ${resolvedVideo}`);
  if (!fs.existsSync(resolvedMusic)) throw new Error(`master mix: music not found ${resolvedMusic}`);

  const fadeOutStart = Math.max(0, durationSeconds - 2);
  const tmpOut = resolvedVideo.replace(/\.mp4$/i, `_mastered_${Date.now()}.mp4`);

  // [1:a] music: high/low-pass to carve space for the voice, then ducked by the
  // narration [0:a] via sidechaincompress; mixed back with the narration; whole
  // mix normalized to -14 LUFS; fade in at the top and out at the tail.
  // release=200ms: narration pauses run 0.3-0.5 s, and a 600 ms release never
  // let the bed back up inside one, so between lines it stayed ducked and the
  // score was inaudible exactly where it should be heard.
  // The mix, up to but not including loudness normalisation. Built once and
  // reused by both loudnorm passes so the measurement describes exactly the
  // signal the second pass normalises.
  const levels = await measureMixLevels(resolvedVideo, resolvedMusic, durationSeconds, signal);
  const bed = levels ? bedGainDb(levels, gainDb) : null;
  const premix =
    `[1:a]${MUSIC_EQ},volume=${musicVolumeFor(gainDb, levels)}[mraw];` +
    `[mraw][0:a]sidechaincompress=threshold=0.03:ratio=8:attack=15:release=200[mduck];` +
    `[0:a][mduck]amix=inputs=2:duration=first:dropout_transition=0`;

  // Two passes, not one. Single-pass loudnorm is a DYNAMIC normaliser: it
  // gain-rides the programme in real time, which pumps under a ducked music bed
  // and does not reliably land on the target it was asked for. Measuring first
  // and then applying a linear gain with those measurements is the only mode
  // that actually delivers -14 LUFS / -1.5 dBTP, which is what this function
  // claims to do and what every platform normalises against.
  const measured = await measureLoudness(resolvedVideo, resolvedMusic, premix, durationSeconds, signal);

  const filter =
    `${premix},` +
    `${loudnormFilter(measured)},` +
    `afade=t=in:st=0:d=1.5,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2[a]`;

  const args = [
    "-y",
    "-i", resolvedVideo,
    "-stream_loop", "-1", "-i", resolvedMusic, // loop music in case it's shorter than the video
    "-filter_complex", filter,
    "-map", "0:v", "-map", "[a]",
    "-c:v", "copy",
    "-c:a", "aac", "-b:a", "192k",
    "-t", String(durationSeconds),
    tmpOut,
  ];

  const stderr = await spawnFfmpeg(args, signal);
  assertChunkOutput(tmpOut, stderr);
  fs.renameSync(tmpOut, resolvedVideo);
  return {
    method: levels ? "measured" : "fallback",
    levels,
    bedGainDb: bed?.gainDb ?? null,
    bedBelowVoiceDb: bed?.bedBelowVoiceDb ?? null,
    clamped: bed?.clamped ?? false,
  };
}

// Trims dead air off the END of a narration clip — "professional editors
// systematically trim the microseconds of silence... before a cut." Only the
// TAIL is trimmed (never the head): our scenes are concatenated back-to-back,
// so trailing silence is exactly the dead air sitting right before the hard
// cut to the next scene, and trimming it doesn't require shifting the
// per-word timestamp JSON already written alongside this file (every
// timestamp is relative to t=0 at the start, which is untouched). Leaves a
// small `stop_silence` buffer so the cut isn't a razor-abrupt clip. Silently
// no-ops (keeps the original) on any failure or if the result looks
// over-trimmed, so a misfire never damages narration.
export async function trimTrailingSilence(mp3Path: string, signal?: AbortSignal): Promise<void> {
  const resolved = path.resolve(mp3Path);
  if (!fs.existsSync(resolved)) return;

  const originalDuration = probeDuration(resolved);
  if (originalDuration <= 0) return;

  const tmpOut = resolved.replace(/\.mp3$/i, `_trimmed_${Date.now()}.mp3`);
  try {
    await spawnFfmpeg([
      "-y", "-i", resolved,
      "-af", "silenceremove=stop_periods=1:stop_duration=0.3:stop_threshold=-45dB:stop_silence=0.15",
      // VBR ~245kbps, not the old CBR 128k. This re-encode exists only to shave
      // dead air off a tail; doing it at half the source bitrate degraded every
      // narration clip in the pipeline before it had even been muxed once.
      "-c:a", "libmp3lame", "-q:a", "0",
      tmpOut,
    ], signal);

    const trimmedDuration = probeDuration(tmpOut);
    // Safety clamp: real speech should never be mostly silence. If the trim
    // removed more than a couple seconds or a large fraction of the clip,
    // trust the original over a probable false-positive VAD cut.
    const removed = originalDuration - trimmedDuration;
    const overTrimmed = trimmedDuration <= 0 || removed > 2.5 || trimmedDuration < originalDuration * 0.5;
    if (overTrimmed) {
      try { fs.unlinkSync(tmpOut); } catch { /* nothing to clean up */ }
      return;
    }
    fs.renameSync(tmpOut, resolved);
  } catch {
    try { fs.unlinkSync(tmpOut); } catch { /* nothing to clean up */ }
    // Non-fatal — the render proceeds with the untrimmed (still valid) audio.
  }
}
