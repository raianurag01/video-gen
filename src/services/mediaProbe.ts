import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { FFMPEG, FFPROBE, spawnFfmpeg } from "../core/ffmpeg";

// ─────────────────────────────────────────────────────────────────────────────
// Media ingest: probe, proxy, thumbnails, scene detection.
//
// Editors spend roughly 3x more time preparing footage than cutting it, and
// most of that work happens before the timeline exists. This module is that
// prep step — everything the timeline and the editing agents need to know about
// a file they did not generate.
// ─────────────────────────────────────────────────────────────────────────────

export interface MediaInfo {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  /**
   * Duration of the VIDEO stream specifically, which is not always the
   * container's. A silent track generated at full length over a truncated
   * picture reports a perfectly healthy `durationSeconds` while the video is a
   * fraction of it — a real failure that passed every check until this existed.
   * 0 when there is no video stream or the container does not say.
   */
  videoDurationSeconds: number;
  /** Container rotation metadata — a phone clip can be portrait despite a landscape frame. */
  rotationDegrees: number;
  sizeBytes: number;
  /** A still, not footage. Decided by codec, not by file extension. */
  isImage: boolean;
  /**
   * EXIF orientation (1-8), 1 meaning upright. Phone cameras record the sensor
   * frame and store the intended rotation here rather than rotating the pixels,
   * and ffmpeg does NOT apply it when decoding a still — so anything that skips
   * this renders half a camera roll sideways.
   */
  exifOrientation: number;
}

/** Still-image codecs ffprobe reports in a video stream slot. */
const IMAGE_CODECS = new Set(["mjpeg", "png", "webp", "bmp", "gif", "tiff", "jpeg2000", "apng"]);

/**
 * EXIF orientation -> the ffmpeg filter that undoes it. Values 2/4/5/7 are the
 * mirrored cases; they are rare from a camera but common from screenshots and
 * some editors, so they are handled rather than silently left flipped.
 */
export function exifTransposeFilter(orientation: number): string | null {
  switch (orientation) {
    case 2: return "hflip";
    case 3: return "transpose=1,transpose=1";
    case 4: return "vflip";
    case 5: return "transpose=0";
    case 6: return "transpose=1";
    case 7: return "transpose=3";
    case 8: return "transpose=2";
    default: return null;
  }
}

function ffprobeJson(filePath: string): any {
  const res = spawnSync(
    FFPROBE,
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath],
    { stdio: "pipe", maxBuffer: 16 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for ${filePath}: ${res.stderr?.toString().slice(-300)}`);
  }
  return JSON.parse(res.stdout.toString());
}

/** "30000/1001" -> 29.97. Returns 0 when the value is missing or degenerate. */
export function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 0;
  const [num, den] = raw.split("/").map(Number);
  if (!num || !den) return Number(raw) || 0;
  return Number((num / den).toFixed(3));
}

export function probeMedia(filePath: string): MediaInfo {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`media not found: ${resolved}`);
  const data = ffprobeJson(resolved);

  const streams: any[] = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");

  let rotation = 0;
  const rotateTag = video?.tags?.rotate ?? video?.side_data_list?.find((d: any) => d.rotation)?.rotation;
  if (rotateTag !== undefined) rotation = ((Number(rotateTag) % 360) + 360) % 360;

  const codec: string = video?.codec_name ?? "";
  // A single-frame video stream in one of the still codecs. Extension is not
  // consulted: a .png that is really an animated APNG is footage, and a
  // mis-named .dat that decodes as mjpeg is a photo.
  const isImage = IMAGE_CODECS.has(codec) && Number(video?.nb_frames ?? 1) <= 1;

  const orientationTag =
    video?.tags?.Orientation ?? video?.tags?.orientation ??
    data.format?.tags?.Orientation ?? data.format?.tags?.orientation;
  const exifOrientation = Number(orientationTag) >= 1 && Number(orientationTag) <= 8
    ? Number(orientationTag)
    : 1;

  return {
    durationSeconds: Number(data.format?.duration ?? 0) || 0,
    width: Number(video?.width ?? 0),
    height: Number(video?.height ?? 0),
    fps: parseFrameRate(video?.avg_frame_rate ?? video?.r_frame_rate),
    videoDurationSeconds: Number(video?.duration ?? 0) || 0,
    hasAudio: !!audio,
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    rotationDegrees: rotation,
    sizeBytes: fs.statSync(resolved).size,
    isImage,
    exifOrientation,
  };
}

/**
 * A small, seekable proxy. Editing decisions get made against this — scrubbing a
 * 4K source in a browser is miserable, and every agent-facing preview wants
 * something cheap to decode. The original is never touched.
 */
export async function generateProxy(
  srcPath: string,
  outPath: string,
  opts: { height?: number; crf?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const height = opts.height ?? 480;
  const dir = path.dirname(outPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  await spawnFfmpeg([
    "-y", "-i", path.resolve(srcPath),
    // -2 keeps width even, which H.264 requires.
    "-vf", `scale=-2:${height}`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", String(opts.crf ?? 30),
    // Frequent keyframes: the point of a proxy is that seeking is instant.
    "-g", "30",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    outPath,
  ], opts.signal);

  return outPath;
}

/**
 * Evenly spaced thumbnails for a scrub strip. `count` frames across the whole
 * duration, written as thumb_000.jpg…
 */
export async function generateThumbnails(
  srcPath: string,
  outDir: string,
  opts: { count?: number; width?: number; durationSeconds?: number; signal?: AbortSignal } = {}
): Promise<string[]> {
  const count = Math.max(1, opts.count ?? 12);
  const width = opts.width ?? 240;
  const duration = opts.durationSeconds ?? probeMedia(srcPath).durationSeconds;
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // fps=count/duration yields exactly `count` frames spread across the file.
  const rate = duration > 0 ? count / duration : 1;
  await spawnFfmpeg([
    "-y", "-i", path.resolve(srcPath),
    "-vf", `fps=${rate.toFixed(6)},scale=${width}:-2`,
    "-frames:v", String(count),
    path.join(outDir, "thumb_%03d.jpg"),
  ], opts.signal);

  return fs.readdirSync(outDir)
    .filter((f) => /^thumb_\d+\.jpg$/.test(f))
    .sort()
    .map((f) => path.join(outDir, f));
}

/**
 * Shot boundaries, via ffmpeg's scene-change score. No model required — this is
 * a frame-difference metric, so it catches hard cuts reliably and dissolves
 * poorly. `threshold` is 0-1; 0.3-0.4 is the usual working range.
 */
export async function detectSceneChanges(
  srcPath: string,
  opts: { threshold?: number; signal?: AbortSignal } = {}
): Promise<number[]> {
  const threshold = opts.threshold ?? 0.35;
  // Nothing is encoded; we only want the showinfo lines ffmpeg prints to stderr.
  const stderr = await spawnFfmpeg([
    "-i", path.resolve(srcPath),
    "-filter:v", `select='gt(scene,${threshold})',showinfo`,
    "-f", "null", "-",
  ], opts.signal);

  const times: number[] = [];
  const re = /pts_time:([0-9.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr)) !== null) {
    const t = Number(m[1]);
    if (Number.isFinite(t)) times.push(Number(t.toFixed(3)));
  }
  return times;
}

/** Extracts the audio track for transcription. Mono 16k is what STT wants. */
export async function extractAudioTrack(
  srcPath: string,
  outPath: string,
  signal?: AbortSignal
): Promise<string> {
  const dir = path.dirname(outPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  await spawnFfmpeg([
    "-y", "-i", path.resolve(srcPath),
    "-vn", "-ac", "1", "-ar", "16000",
    "-c:a", "libmp3lame", "-b:a", "64k",
    outPath,
  ], signal);
  return outPath;
}


export interface CropBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Finds baked-in letterbox/pillarbox bars.
 *
 * Downloaded and re-exported footage very often carries black bars burned into
 * the frame — a 2.39:1 film inside a 16:9 container, for instance. Reframing
 * such a file to vertical without stripping them first spends a fifth of the
 * output on black, and any subject tracking is measuring against the wrong
 * picture area.
 *
 * Sampled at several points rather than one, because a single probe can land on
 * a fade, a dark shot, or a title card and report the whole frame as bars. The
 * LARGEST detected picture area wins, which is the safe direction to err: a
 * crop that is slightly too generous keeps a black sliver, whereas one that is
 * too aggressive cuts real picture off permanently.
 */
export async function detectLetterbox(
  srcPath: string,
  opts: { samples?: number; durationSeconds?: number; signal?: AbortSignal } = {}
): Promise<CropBox | null> {
  const resolved = path.resolve(srcPath);
  const info = probeMedia(resolved);
  const duration = opts.durationSeconds ?? info.durationSeconds;
  const samples = Math.max(1, opts.samples ?? 3);

  const boxes: CropBox[] = [];
  for (let i = 0; i < samples; i++) {
    // Spread probes across the middle of the file, avoiding the very start and
    // end where fades and title cards live.
    const at = duration * (0.2 + (0.6 * i) / Math.max(1, samples - 1 || 1));
    try {
      const stderr = await spawnFfmpeg([
        "-ss", at.toFixed(2),
        "-i", resolved,
        "-t", "3",
        "-vf", "cropdetect=24:2:0",
        "-f", "null", "-",
      ], opts.signal);
      const matches = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
      const last = matches[matches.length - 1];
      if (last) {
        boxes.push({
          width: Number(last[1]),
          height: Number(last[2]),
          x: Number(last[3]),
          y: Number(last[4]),
        });
      }
    } catch {
      // A failed probe is not fatal — the other samples still inform the result.
    }
  }

  if (boxes.length === 0) return null;

  // Widest and tallest picture found across the samples.
  const best = boxes.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));

  // Ignore trivial differences; H.264 also needs even dimensions.
  const trimmedX = info.width - best.width;
  const trimmedY = info.height - best.height;
  if (trimmedX < 4 && trimmedY < 4) return null;

  return {
    x: best.x - (best.x % 2),
    y: best.y - (best.y % 2),
    width: best.width - (best.width % 2),
    height: best.height - (best.height % 2),
  };
}


/**
 * Finds the real picture area by measuring how much of each row and column is
 * actually lit — not merely whether *any* pixel in it is.
 *
 * `cropdetect` asks "does this line contain a non-black pixel?", which a burned-
 * in watermark answers yes to. Broadcast footage very often carries a channel
 * bug or a title card sitting INSIDE the letterbox: cropdetect then reports the
 * picture as starting where the logo starts, and a vertical crop taken from the
 * middle of the frame gets the logo's black background with no logo in it.
 * Observed live on a film clip whose top bar contained the studio name — a
 * constant 149px black band survived into every frame of the output.
 *
 * Requiring a minimum FRACTION of lit pixels ignores anything small, because a
 * watermark spans a little of a line while real picture spans most of it.
 */
export async function detectContentBox(
  srcPath: string,
  opts: {
    samples?: number;
    /** 0-255 luma above which a pixel counts as lit. */
    lumaThreshold?: number;
    /** Fraction of a line that must be lit for it to count as picture. */
    coverage?: number;
    durationSeconds?: number;
    signal?: AbortSignal;
  } = {}
): Promise<CropBox | null> {
  const resolved = path.resolve(srcPath);
  const info = probeMedia(resolved);
  const duration = opts.durationSeconds ?? info.durationSeconds;
  const samples = Math.max(1, opts.samples ?? 5);
  const luma = opts.lumaThreshold ?? 26;
  // 0.35 sits in the middle of a wide stable plateau measured on real footage
  // (0.25-0.65 all produced the same geometry), well clear of the ~12% that two
  // corner watermarks occupy and well under what any real picture row covers.
  const coverage = opts.coverage ?? 0.35;

  // Analysed at a reduced width; bar geometry does not need full resolution,
  // and the decode is far cheaper.
  const AW = 160;
  const AH = Math.max(2, Math.round((info.height / info.width) * AW / 2) * 2);
  const tmp = path.join(path.dirname(resolved), `.contentbox_${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });

  const tops: number[] = [];
  const bottoms: number[] = [];
  const lefts: number[] = [];
  const rights: number[] = [];

  try {
    for (let i = 0; i < samples; i++) {
      const at = duration * (0.15 + (0.7 * i) / Math.max(1, samples - 1));
      const out = path.join(tmp, `s${i}.ppm`);
      try {
        await spawnFfmpeg([
          "-y", "-ss", at.toFixed(2), "-i", resolved,
          "-frames:v", "1", "-vf", `scale=${AW}:${AH}`, "-pix_fmt", "rgb24", out,
        ], opts.signal);
      } catch { continue; }
      if (!fs.existsSync(out)) continue;

      const buf = fs.readFileSync(out);
      // Binary PPM header: P6 <w> <h> <maxval>, then raw RGB.
      let off = 2, fields = 0;
      while (off < buf.length && fields < 3) {
        while (off < buf.length && /\s/.test(String.fromCharCode(buf[off]))) off++;
        if (String.fromCharCode(buf[off]) === "#") {
          while (off < buf.length && buf[off] !== 0x0a) off++;
          continue;
        }
        while (off < buf.length && !/\s/.test(String.fromCharCode(buf[off]))) off++;
        fields++;
      }
      off++;

      const lit = (x: number, y: number): boolean => {
        const i2 = off + (y * AW + x) * 3;
        return 0.299 * buf[i2] + 0.587 * buf[i2 + 1] + 0.114 * buf[i2 + 2] > luma;
      };

      let top = 0, bottom = AH - 1, left = 0, right = AW - 1;
      while (top < AH) {
        let c = 0;
        for (let x = 0; x < AW; x++) if (lit(x, top)) c++;
        if (c / AW >= coverage) break;
        top++;
      }
      while (bottom > top) {
        let c = 0;
        for (let x = 0; x < AW; x++) if (lit(x, bottom)) c++;
        if (c / AW >= coverage) break;
        bottom--;
      }
      while (left < AW) {
        let c = 0;
        for (let y = top; y <= bottom; y++) if (lit(left, y)) c++;
        if (c / Math.max(1, bottom - top + 1) >= coverage) break;
        left++;
      }
      while (right > left) {
        let c = 0;
        for (let y = top; y <= bottom; y++) if (lit(right, y)) c++;
        if (c / Math.max(1, bottom - top + 1) >= coverage) break;
        right--;
      }
      tops.push(top); bottoms.push(bottom); lefts.push(left); rights.push(right);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (tops.length === 0) return null;

  // Median across samples: one dark or faded shot cannot skew the geometry.
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const sx = info.width / AW;
  const sy = info.height / AH;

  const x = Math.floor(med(lefts) * sx);
  const y = Math.floor(med(tops) * sy);
  const w = Math.ceil((med(rights) - med(lefts) + 1) * sx);
  const h = Math.ceil((med(bottoms) - med(tops) + 1) * sy);

  if (info.width - w < 4 && info.height - h < 4) return null;

  return {
    x: Math.max(0, x - (x % 2)),
    y: Math.max(0, y - (y % 2)),
    width: Math.min(info.width - x, w - (w % 2)),
    height: Math.min(info.height - y, h - (h % 2)),
  };
}

/**
 * Measures the colour statistics a shot match needs, via ffmpeg `signalstats`.
 *
 * One frame is enough for a still and is what makes this cheap; for footage it
 * samples the first frame at `atSeconds`, which is a deliberate simplification —
 * matching a clip properly would average across it, but a shot match on the
 * opening frame is what the cut actually shows first.
 *
 * `YDIF`/`YLOW`/`YHIGH` are not used for spread because a single hot pixel sets
 * YHIGH. The 10th-to-90th percentile band is what the eye reads as contrast, so
 * that is what is measured.
 */
export function probeShotStats(
  filePath: string,
  atSeconds = 0
): { yavg: number; yspread: number; uavg: number; vavg: number; uspread: number; vspread: number } {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`media not found: ${resolved}`);

  // `-ss` is omitted entirely at t=0, not passed as "-ss 0". Seeking into a
  // single-frame input consumes the only frame there is: `-ss 0 -i photo.jpg`
  // emits no frames and therefore no statistics at all, which showed up as
  // every photograph in a set measuring the identical fallback value.
  const seek = atSeconds > 0 ? ["-ss", String(atSeconds)] : [];

  const res = spawnSync(
    FFMPEG,
    [
      "-v", "error",
      ...seek,
      "-i", resolved,
      "-frames:v", "1",
      "-vf", "signalstats,metadata=mode=print:file=-",
      "-f", "null", "-",
    ],
    { stdio: "pipe", maxBuffer: 8 * 1024 * 1024 }
  );

  const text = `${res.stdout?.toString() ?? ""}${res.stderr?.toString() ?? ""}`;
  const read = (key: string): number | null => {
    const m = new RegExp(`lavfi\.signalstats\.${key}=([-0-9.]+)`).exec(text);
    return m ? Number(m[1]) : null;
  };

  const yavg = read("YAVG");
  if (yavg === null) {
    // A neutral reading rather than a throw: an unmeasurable shot should drop
    // out of the match (its correction computes to ~zero) rather than fail the
    // whole render over a grade.
    return { yavg: 128, yspread: 64, uavg: 128, vavg: 128, uspread: 0, vspread: 0 };
  }

  // The 10th-to-90th percentile band on each plane. LOW/HIGH rather than
  // MIN/MAX because a single hot pixel sets MAX, and the band is what the eye
  // actually reads as contrast (luma) and colourfulness (chroma).
  const band = (k: string) => Math.max(0, (read(`${k}HIGH`) ?? 128) - (read(`${k}LOW`) ?? 128));
  return {
    yavg,
    yspread: Math.max(1, band("Y")),
    uavg: read("UAVG") ?? 128,
    vavg: read("VAVG") ?? 128,
    uspread: band("U"),
    vspread: band("V"),
  };
}
