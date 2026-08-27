import fs from "fs";
import path from "path";
import { spawnFfmpeg } from "../core/ffmpeg";
import { logger } from "../core/logger";

// ─────────────────────────────────────────────────────────────────────────────
// Narration polish — the broadcast chain applied to each scene's voice clip.
//
// This runs on the PER-SCENE files, because those are what the renderer reads
// (render.ts and timeline.ts both resolve `voiceover_scenes/`). The feature this
// replaces applied its filters only to the concatenated `voiceover.mp3`, which
// nothing renders — so it changed the dashboard preview and left the finished
// video untouched. Any audio processing that does not land here does not exist.
//
// Every constant below was measured on real ElevenLabs output rather than taken
// from a source, because three separate research documents disagreed and two of
// them were wrong about this voice:
//
//   band        rms      crest     reading
//   250-500   -35.4 dB   19.1      loudest region; needs a gentle cut, not the
//                                  "+1-2 dB for warmth" a human-voice chain wants
//   3000-5000 -48.9 dB   24.2      QUIETEST region — the presence band is a
//                                  trough here, so it gets boosted, not cut
//   5000-6500 -48.0 dB   25.7      burstiest band = where sibilance actually is
//   8000-10k  -44.2 dB   23.3      loud but the LEAST bursty of the high bands:
//                                  steady brightness, not "s" sounds. De-essing
//                                  here would dull the voice and catch nothing.
//
// Measured loudness range was 1.40-2.20 LU, well under the 3-6 LU one document
// asserted. The voice arrives heavily compressed already, which is why the
// compressor here is gentle and a 4:1 ratio would be badly wrong.
// ─────────────────────────────────────────────────────────────────────────────

/** Integrated loudness the voice bus should hit BEFORE music is summed in. */
export const VOICE_BUS_LUFS = -16.0;

/**
 * Upstream true-peak ceiling, deliberately well below the -1.5 dBTP master.
 * The voice is not the finished mix: music and SFX are summed on top of it, so
 * leaving only 1.5 dB here would arrive at the master already full and force
 * the final loudnorm to squash rather than simply set a level.
 */
export const VOICE_BUS_CEILING_DBTP = -3.0;

/**
 * Widest static gain a single clip may receive.
 *
 * EBU R128 integrates over a 3-second window, so a 2-second scene cannot fill
 * it and the reported figure gets noisy. The clamp means a bad measurement
 * produces a slightly-off clip rather than a violently wrong one.
 */
export const MAX_STATIC_GAIN_DB = 12;

/**
 * How much peak reduction the downstream limiter may be asked to perform.
 *
 * The first version of this clamped the static gain against the clip's RAW
 * peak, which sounds prudent and is wrong: measured on a real clip at -25.88
 * LUFS with a -6.98 dBTP peak, reaching the -16 LUFS bus target needs +9.88 dB,
 * but a raw-peak clamp permits only +3.98 — landing every clip ~7 dB under
 * target and defeating the entire point of the stage.
 *
 * Speech has a high crest factor (18.9 dB measured here) because of a handful
 * of plosive transients. Reducing that is exactly what the compressor and
 * limiter are for. So the gain is allowed to overshoot the ceiling by this
 * much, on the understanding that the limiter will catch it — bounded, because
 * asking a limiter for unlimited reduction is how you get audible pumping.
 */
export const MAX_LIMITING_DB = 6;

export interface ClipMeasurement {
  integratedLufs: number;
  truePeakDb: number;
  durationSeconds: number;
  /** False when the clip is too short for the integration window to fill. */
  reliable: boolean;
}

export interface StaticGain {
  gainDb: number;
  /** Why the raw calculation was overridden, when it was. */
  clampedBy: "none" | "range" | "peak";
}

/**
 * The gain that moves this clip to the bus target without breaching the
 * ceiling.
 *
 * Static gain rather than per-clip loudnorm on purpose: a static multiplier
 * changes macro-loudness without touching the crest factor, so it cannot pump.
 * Running loudnorm per clip on 2-8 second scenes drops it into dynamic mode on
 * incomplete data, which audibly destroys the delivery.
 *
 * Pure so the arithmetic — the part that is easy to get subtly wrong — is
 * testable without invoking ffmpeg.
 */
export function computeStaticGain(
  m: ClipMeasurement,
  targetLufs = VOICE_BUS_LUFS,
  ceilingDbTp = VOICE_BUS_CEILING_DBTP
): StaticGain {
  const wanted = targetLufs - m.integratedLufs;

  // Headroom counts the limiter's allowance, not just the bare ceiling: the
  // limiter downstream is there to absorb transient peaks, and refusing to use
  // it means never reaching the target. See MAX_LIMITING_DB.
  const headroom = ceilingDbTp + MAX_LIMITING_DB - m.truePeakDb;

  let gainDb = wanted;
  let clampedBy: StaticGain["clampedBy"] = "none";

  if (gainDb > headroom) {
    gainDb = headroom;
    clampedBy = "peak";
  }
  if (Math.abs(gainDb) > MAX_STATIC_GAIN_DB) {
    gainDb = Math.sign(gainDb) * MAX_STATIC_GAIN_DB;
    clampedBy = "range";
  }

  return { gainDb: Number(gainDb.toFixed(2)), clampedBy };
}

/** dBTP to the linear value alimiter's `limit` expects. */
export function dbToLinear(db: number): number {
  return Number(Math.pow(10, db / 20).toFixed(9));
}

export interface PolishOptions {
  gainDb: number;
  /**
   * Which host this line belongs to. Two voices are separated by complementary
   * EQ and compressor timing — the broadcast method — rather than by giving one
   * of them a different synthesis character upstream.
   */
  speakerId?: string;
  ceilingDbTp?: number;
}

/**
 * The filter chain.
 *
 * Order matters and each position is load-bearing:
 *
 *   highpass      first, so subsonic energy never reaches the compressor's
 *                 detector and triggers gain reduction you cannot hear
 *   low-mid cut   before compression, so the compressor responds to the voice
 *                 rather than to a resonance
 *   deesser       before the compressor, because the compressor would otherwise
 *                 pump on sibilant peaks. Safe here specifically because makeup
 *                 is neutral — with makeup gain the sibilance would come back
 *   compressor    gentle; the source is already at 1.4-2.2 LU
 *   presence      AFTER compression, or the boost just pushes the signal over
 *                 the threshold and gets squashed back down
 *   limiter       last, enforcing the ceiling
 *
 * Verified sample-accurate: 176,400 samples in, 176,400 out. Nothing here
 * changes duration, which is non-negotiable — the word-level caption timings
 * are aligned to the original audio and any time-stretch desyncs every subtitle.
 */
export function buildPolishChain(opts: PolishOptions): string {
  const isHostB = opts.speakerId === "host_B";
  const ceiling = opts.ceilingDbTp ?? VOICE_BUS_CEILING_DBTP;

  // Complementary EQ: each host's presence peak sits where the other's cut is,
  // so alternating lines stay distinct without either sounding processed.
  const presenceHz = isHostB ? 3400 : 4200;
  const mudHz = isHostB ? 350 : 300;

  // Host A reads tight and forward, host B slightly looser — the same
  // separation a broadcast engineer gets from compressor timing.
  const attack = isHostB ? 22 : 12;
  const release = isHostB ? 150 : 110;

  return [
    `volume=${opts.gainDb}dB`,
    // deesser only accepts planar double; ffmpeg will insert this itself, but
    // being explicit keeps the graph from depending on that.
    `aformat=sample_fmts=dblp:sample_rates=44100`,
    // 60-120 Hz measured at -42.7 dB and this voice's fundamental sits well
    // above it, so 85 removes rumble without thinning the body.
    `highpass=f=85:p=2`,
    `equalizer=f=${mudHz}:t=q:w=1.2:g=-1.5`,
    // i=0.30 is calibrated, and the calibration matters more than it looks.
    //
    // Two things about ffmpeg's deesser were learned by measuring it rather
    // than reading about it:
    //
    //   1. `f` DOES NOT steer it to a frequency. Swept across its whole range,
    //      the ratio of cut at 5-6.5 kHz to cut at 8-10 kHz stayed pinned at
    //      0.57. It is a broad, fixed-shape processor, so the plan to "centre
    //      it on the burstiest band" was never available.
    //   2. Intensity is raised to the FIFTH POWER internally, so the control is
    //      violently non-linear. Measured in-chain, net of the static gain:
    //
    //        i      3-5kHz   5-6.5kHz   8-10kHz
    //        0.25    +2.6      +2.50     +1.78
    //        0.30    +2.19     +1.23     -0.75   <- here
    //        0.35    -0.9      -0.86     -4.39   <- falls off a cliff
    //
    // 0.30 leaves presence lifted more than sibilance — a favourable tilt
    // rather than a cut — while holding 8-10 kHz roughly flat. At 0.35 the
    // filter guts 4.4 dB out of the brightness the voice needs. Raise toward
    // 0.32 only if real scripts sound sibilant; do not go past it.
    `deesser=i=0.30:m=0.45:f=0.50:s=o`,
    // threshold 0.25 (-12 dBFS) and makeup 1.5 (+3.5 dB) are CALIBRATED, not
    // taken from a source. At threshold 0.1 with neutral makeup the chain lost
    // 5.97 dB — the static gain said +10.4 and the file came out at -21.97 LUFS
    // instead of -16, because a compressor's insertion loss depends on the level
    // reaching it and the gain stage sits in front. Measured sweep:
    //
    //   threshold  0.10   0.15   0.20   0.25   0.35   0.50
    //   shortfall -5.97  -4.38  -3.49  -2.91  -2.14  -1.64  dB
    //
    // Raising the threshold further would have fixed the level by switching the
    // compressor off, so makeup compensates its own reduction instead. A FIXED
    // makeup is correct here only because the static gain runs first: every clip
    // reaches this stage at the same operating level, so the compressor behaves
    // identically on all of them. Verified end to end at -16.22 LUFS.
    `acompressor=level_in=1:mode=downward:threshold=0.25:ratio=2:attack=${attack}:release=${release}:makeup=1.5:knee=6:detection=rms`,
    // Into the measured trough. Modest: the band is quiet, not absent.
    `equalizer=f=${presenceHz}:t=q:w=1.0:g=2.0`,
    // level=0 stops the limiter from "optimising" the level back up and
    // undoing the static gain we just calculated.
    `alimiter=level_in=1:level_out=1:limit=${dbToLinear(ceiling)}:attack=5:release=50:level=0`,
  ].join(",");
}

/** Reads integrated loudness and true peak via loudnorm's analysis pass. */
export async function measureClip(filePath: string): Promise<ClipMeasurement | null> {
  try {
    const stderr = await spawnFfmpeg([
      "-hide_banner",
      "-i", filePath,
      "-af", `loudnorm=I=${VOICE_BUS_LUFS}:TP=${VOICE_BUS_CEILING_DBTP}:print_format=json`,
      "-f", "null", "-",
    ]);

    const start = stderr.lastIndexOf("{");
    const end = stderr.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    const j = JSON.parse(stderr.slice(start, end + 1)) as Record<string, string>;

    const durMatch = stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
    const durationSeconds = durMatch
      ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
      : 0;

    const integratedLufs = Number(j.input_i);
    const truePeakDb = Number(j.input_tp);
    if (!Number.isFinite(integratedLufs) || !Number.isFinite(truePeakDb)) return null;

    return {
      integratedLufs,
      truePeakDb,
      durationSeconds,
      reliable: durationSeconds >= 3,
    };
  } catch {
    return null;
  }
}

export interface PolishResult {
  applied: boolean;
  gainDb?: number;
  measured?: ClipMeasurement;
  reason?: string;
}

/**
 * Measures, then polishes a scene clip in place.
 *
 * Non-fatal by design: any failure leaves the original untouched and the render
 * proceeds with unpolished but perfectly valid narration. Losing polish is a
 * quality regression; failing the render over it would be worse.
 */
export async function polishNarrationClip(
  filePath: string,
  opts: { speakerId?: string; signal?: AbortSignal } = {}
): Promise<PolishResult> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) return { applied: false, reason: "file not found" };

  const measured = await measureClip(resolved);
  if (!measured) return { applied: false, reason: "measurement failed" };

  const { gainDb, clampedBy } = computeStaticGain(measured);
  const chain = buildPolishChain({ gainDb, speakerId: opts.speakerId });

  const tmp = resolved.replace(/\.mp3$/i, `_polished_${Date.now()}.mp3`);
  try {
    await spawnFfmpeg([
      "-y", "-i", resolved,
      "-af", chain,
      "-ar", "44100",
      // VBR ~245kbps. This clip is already one MP3 generation old; a second at
      // 128k would be audible on the sibilance this chain just spent effort on.
      "-c:a", "libmp3lame", "-q:a", "0",
      tmp,
    ], opts.signal);

    if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
      return { applied: false, reason: "polish produced an unusable file" };
    }

    fs.renameSync(tmp, resolved);
    logger.info(
      { file: path.basename(resolved), gainDb, clampedBy, lufs: measured.integratedLufs, reliable: measured.reliable },
      "Narration polished"
    );
    return { applied: true, gainDb, measured };
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    return { applied: false, reason: (err as Error).message };
  }
}
