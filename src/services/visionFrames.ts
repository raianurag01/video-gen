import fs from "fs";
import path from "path";
import { spawnFfmpeg } from "../core/ffmpeg";
import { probeMedia } from "./mediaProbe";
import { logger } from "../core/logger";
import {
  optimalVisionSize,
  estimateImageTokens,
  type VisionProvider,
  type VisionDetail,
} from "../core/visionBudget";
import {
  fingerprint,
  selectKeyframes,
  keyframeReport,
  type RawFrame,
  type Keyframe,
  type KeyframeOptions,
} from "../pipeline/keyframes";

// ─────────────────────────────────────────────────────────────────────────────
// The bridge between a video file and a vision model.
//
// Two savings compound here, and both are large:
//
//   1. Frame SELECTION — most consecutive frames carry no new information, so
//      only the distinctive ones are sent.
//   2. Frame SIZE — an image is billed by tile count, and a full-resolution
//      render costs six times what a single-tile version costs while telling
//      the model nothing extra.
//
// Applied together on a typical clip, the difference between "extract at 2fps
// and send everything at full size" and this is well over an order of magnitude.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Decodes frames as raw RGB at a tiny size purely for fingerprinting. This is
 * NOT the size sent to the model — it only has to be big enough to tell shots
 * apart, and a 64px grid does that as well as a 4K one for a fraction of the
 * decode cost.
 */
const FINGERPRINT_EDGE = 64;

export interface SampleOptions {
  /** Frames per second to examine when deciding what is distinctive. */
  sampleFps?: number;
  keyframes?: KeyframeOptions;
  signal?: AbortSignal;
}

/**
 * Decodes the clip at a low sample rate into raw pixels for fingerprinting.
 * rawvideo to stdout would need a pipe reader; writing tiny PPMs to a temp dir
 * is simpler and the volume is trivial at this size.
 */
async function sampleRawFrames(
  srcPath: string,
  workDir: string,
  fps: number,
  signal?: AbortSignal
): Promise<RawFrame[]> {
  if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });

  await spawnFfmpeg([
    "-y", "-i", path.resolve(srcPath),
    "-vf", `fps=${fps},scale=${FINGERPRINT_EDGE}:${FINGERPRINT_EDGE}`,
    "-pix_fmt", "rgb24",
    "-f", "image2",
    path.join(workDir, "fp_%05d.ppm"),
  ], signal);

  const files = fs.readdirSync(workDir).filter((f) => /^fp_\d+\.ppm$/.test(f)).sort();
  const frames: RawFrame[] = [];

  for (let i = 0; i < files.length; i++) {
    const buf = fs.readFileSync(path.join(workDir, files[i]));
    // Binary PPM: "P6\n<w> <h>\n255\n" then raw RGB. Skip three whitespace-
    // delimited header fields after the magic to find the pixel offset.
    let offset = 2;
    let fields = 0;
    while (offset < buf.length && fields < 3) {
      while (offset < buf.length && /\s/.test(String.fromCharCode(buf[offset]))) offset++;
      if (String.fromCharCode(buf[offset]) === "#") {
        while (offset < buf.length && buf[offset] !== 0x0a) offset++;
        continue;
      }
      while (offset < buf.length && !/\s/.test(String.fromCharCode(buf[offset]))) offset++;
      fields++;
    }
    offset++; // the single whitespace byte after the maxval

    frames.push({
      t: i / fps,
      width: FINGERPRINT_EDGE,
      height: FINGERPRINT_EDGE,
      pixels: new Uint8Array(buf.buffer, buf.byteOffset + offset, FINGERPRINT_EDGE * FINGERPRINT_EDGE * 3),
      channels: 3,
    });
  }

  return frames;
}

export interface VisionFrame {
  t: number;
  path: string;
  width: number;
  height: number;
  estimatedTokens: number;
}

export interface VisionFrameResult {
  frames: VisionFrame[];
  sampled: number;
  droppedPercent: number;
  totalEstimatedTokens: number;
  /** What the naive approach (every sampled frame, full size) would have cost. */
  naiveEstimatedTokens: number;
}

/**
 * Extracts the frames worth showing a model, at the size worth showing them at.
 *
 * Reports both the actual and the naive cost, because an optimisation nobody
 * measures is an optimisation nobody can tell has broken.
 */
export async function extractVisionFrames(
  srcPath: string,
  outDir: string,
  opts: SampleOptions & { provider?: VisionProvider; detail?: VisionDetail } = {}
): Promise<VisionFrameResult> {
  const provider = opts.provider ?? "gemini";
  const detail = opts.detail ?? "high";
  const sampleFps = opts.sampleFps ?? 2;

  const info = probeMedia(srcPath);
  const target = optimalVisionSize({ width: info.width, height: info.height }, provider, detail);
  const perFrameTokens = estimateImageTokens(target, provider, detail);
  const naivePerFrame = estimateImageTokens({ width: info.width, height: info.height }, provider, detail);

  const fpDir = path.join(outDir, ".fingerprints");
  let raw: RawFrame[] = [];
  try {
    raw = await sampleRawFrames(srcPath, fpDir, sampleFps, opts.signal);
  } finally {
    // The fingerprint frames are scratch; only the selection survives.
    try { fs.rmSync(fpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const prints = raw.map(fingerprint);
  const chosen: Keyframe[] = selectKeyframes(prints, opts.keyframes);
  const report = keyframeReport(prints.length, chosen.length);

  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const frames: VisionFrame[] = [];
  for (const kf of chosen) {
    const out = path.join(outDir, `vf_${kf.t.toFixed(3)}.jpg`);
    await spawnFfmpeg([
      "-y",
      // Keyframe seek: the difference between instant and decoding from zero.
      "-ss", kf.t.toFixed(3),
      "-i", path.resolve(srcPath),
      "-frames:v", "1",
      "-vf", `scale=${target.width}:${target.height}`,
      "-q:v", "4",
      out,
    ], opts.signal);
    if (fs.existsSync(out)) {
      frames.push({ t: kf.t, path: out, width: target.width, height: target.height, estimatedTokens: perFrameTokens });
    }
  }

  const result: VisionFrameResult = {
    frames,
    sampled: prints.length,
    droppedPercent: report.droppedPercent,
    totalEstimatedTokens: frames.length * perFrameTokens,
    naiveEstimatedTokens: prints.length * naivePerFrame,
  };

  logger.info(
    {
      sampled: result.sampled,
      kept: frames.length,
      dropped: `${result.droppedPercent}%`,
      size: `${target.width}x${target.height}`,
      tokens: result.totalEstimatedTokens,
      naiveTokens: result.naiveEstimatedTokens,
      saving: result.naiveEstimatedTokens > 0
        ? `${(100 - (result.totalEstimatedTokens / result.naiveEstimatedTokens) * 100).toFixed(1)}%`
        : "n/a",
    },
    "Vision frames extracted"
  );

  return result;
}
