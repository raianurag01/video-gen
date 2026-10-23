// What files a finished timeline turns into.
//
// This is the second half of the delivery question. `deliverySpec` answers the
// half that had to be settled before the script was written — how long, what
// shape, is anyone speaking. This answers the half that can wait until a master
// exists, and can be answered as many times as you like: which files do you
// want out of it.
//
// Pure. Deciding the arguments is the part that is easy to get subtly wrong, so
// it is separated from running ffmpeg and unit-tested.

import type { DestinationSpec } from "./destinationSpec";

export type ExportFormat = "mp4" | "webm" | "gif";

export interface ExportRequest {
  format: ExportFormat;
  /** Output width in pixels; height follows the source aspect. */
  width: number;
  /** Frames per second. GIFs are usually cut to 12-15 to stay small. */
  fps?: number;
  /** Keep the audio track. Forced off for GIF, which cannot carry one. */
  audio?: boolean;
  /** Quality knob, 0-100, higher is better. Mapped per codec. */
  quality?: number;
  /**
   * Length of the source, when known. Only used to warn about GIF size, which
   * is the one format where the answer can be unusable rather than merely big.
   */
  sourceSeconds?: number;
}

export interface ExportPlan {
  args: string[];
  /** Extension including the dot. */
  extension: string;
  /** What this file is for, in a sentence — surfaced next to the download. */
  describe: string;
  /** Set when the request had to be altered to be possible. */
  notes: string[];
}

/** Width must stay even or H.264 and VP9 both refuse it. */
function evenWidth(w: number): number {
  const clamped = Math.max(64, Math.min(3840, Math.round(w)));
  return clamped % 2 === 0 ? clamped : clamped - 1;
}

/**
 * CRF for a 0-100 quality knob.
 *
 * The two codecs do not share a scale, which is the trap: VP9's useful range
 * runs to about 63 while x264 stops at 51, so a single "crf" number handed to
 * both produces a fine MP4 and a smeared WebM.
 */
function crfFor(format: "mp4" | "webm", quality: number): number {
  const q = Math.max(0, Math.min(100, quality));
  return format === "mp4"
    ? Math.round(51 - (q / 100) * (51 - 16))   // 51 (worst) .. 16 (visually lossless)
    : Math.round(63 - (q / 100) * (63 - 24));  // 63 .. 24
}

/**
 * Rough GIF size, in megabytes.
 *
 * Calibrated against a real export: 21.0s at 640px and 12fps came out at
 * 80.3MB, so roughly 3.8 MB/s at that geometry. Size scales with pixels and
 * with framerate, both close to linearly, because a GIF stores every frame
 * whole rather than encoding the difference between them. That is the whole
 * reason it behaves so unlike a video codec, and why a duration that is
 * unremarkable for MP4 is fatal here.
 *
 * Deliberately an estimate, and a PESSIMISTIC one. It was calibrated on
 * full-frame photography under continuous Ken Burns motion, which is the worst
 * case for GIF because almost every pixel changes every frame. Flat graphics or
 * a mostly-still loop compress far better, so treat this as an upper bound
 * rather than a prediction.
 *
 * The point is to warn BEFORE spending two minutes producing a file nobody can
 * use, and over-warning is the safe direction.
 */
export function estimateGifMegabytes(seconds: number, width: number, fps: number): number {
  const perSecondAtReference = 3.8;             // MB/s at 640px, 12fps
  const pixelScale = (width / 640) ** 2;
  const rateScale = fps / 12;
  return Number((seconds * perSecondAtReference * pixelScale * rateScale).toFixed(1));
}

/** Above this a GIF has stopped being a web asset. */
export const GIF_SIZE_WARNING_MB = 8;

export function planExport(req: ExportRequest, sourcePath: string, outPath: string): ExportPlan {
  const notes: string[] = [];
  const width = evenWidth(req.width);
  if (width !== Math.round(req.width)) {
    notes.push(`width rounded to ${width} — an odd width is rejected by both H.264 and VP9`);
  }
  const quality = req.quality ?? 70;

  if (req.format === "gif") {
    // GIF89a has no audio track at all, so this is a fact rather than a choice.
    if (req.audio) notes.push("audio dropped — the GIF format cannot carry an audio track");
    const fps = req.fps ?? 12;
    if (!req.fps) notes.push("defaulted to 12fps — GIF stores every frame whole, so framerate is the main lever on file size");
    if (width > 800) notes.push(`${width}px is large for a GIF; 480-720px is the usual budget for a web background`);

    // The warning that matters most, and the one only arithmetic can give
    // before the encode: a GIF stores every frame whole, so length costs far
    // more here than in any video codec. A 21s clip at this geometry measured
    // 80MB against 1.5MB for the same thing as WebM.
    if (req.sourceSeconds && req.sourceSeconds > 0) {
      const mb = estimateGifMegabytes(req.sourceSeconds, width, fps);
      if (mb > GIF_SIZE_WARNING_MB) {
        notes.push(
          `this will be roughly ${mb}MB — a GIF stores every frame whole, so ${req.sourceSeconds.toFixed(0)}s ` +
          `is far past what a page can carry. Use the WebM loop, or trim to 2-5 seconds.`
        );
      }
    }

    // One pass, not two. `palettegen` over the whole clip then `paletteuse`
    // against the same frames, wired through a split so ffmpeg only decodes
    // once. A global palette (rather than per-frame) is what stops the
    // background shimmering between frames.
    const filter =
      `[0:v]fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];` +
      `[a]palettegen=max_colors=256:stats_mode=diff[p];` +
      `[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle`;

    return {
      args: ["-y", "-i", sourcePath, "-filter_complex", filter, "-loop", "0", "-an", outPath],
      extension: ".gif",
      describe: `Looping GIF, ${width}px wide at ${fps}fps, silent`,
      notes,
    };
  }

  const fps = req.fps ?? 30;
  const withAudio = req.audio !== false;

  if (req.format === "webm") {
    return {
      args: [
        "-y", "-i", sourcePath,
        "-vf", `fps=${fps},scale=${width}:-2:flags=lanczos`,
        "-c:v", "libvpx-vp9",
        "-crf", String(crfFor("webm", quality)),
        // -b:v 0 is required for VP9 constant-quality mode. Without it CRF is
        // treated as a ceiling on a bitrate-targeted encode and the quality
        // knob quietly does almost nothing.
        "-b:v", "0",
        "-row-mt", "1",
        ...(withAudio ? ["-c:a", "libopus", "-b:a", "128k"] : ["-an"]),
        outPath,
      ],
      extension: ".webm",
      describe: `WebM/VP9, ${width}px wide at ${fps}fps${withAudio ? "" : ", silent"}`,
      notes,
    };
  }

  return {
    args: [
      "-y", "-i", sourcePath,
      "-vf", `fps=${fps},scale=${width}:-2:flags=lanczos`,
      "-c:v", "libx264", "-preset", "medium",
      "-crf", String(crfFor("mp4", quality)),
      "-pix_fmt", "yuv420p",
      // Moves the index to the front so playback can start before the whole
      // file has arrived. Without it a browser waits for the full download.
      "-movflags", "+faststart",
      ...(withAudio ? ["-c:a", "aac", "-b:a", "192k"] : ["-an"]),
      outPath,
    ],
    extension: ".mp4",
    describe: `MP4/H.264, ${width}px wide at ${fps}fps${withAudio ? "" : ", silent"}`,
    notes,
  };
}

export interface ExportPresetDef {
  id: string;
  label: string;
  blurb: string;
  request: ExportRequest;
}

/**
 * The choices offered in the export panel.
 *
 * WebM leads for the web loop rather than GIF, and that ordering is the
 * recommendation: a GIF stores every frame whole in at most 256 colours, so the
 * same three seconds is routinely an order of magnitude larger and visibly
 * banded. GIF stays because some places — an email, a restrictive CMS — will
 * only take an image file.
 */
export const EXPORT_PRESETS: ExportPresetDef[] = [
  {
    id: "master_mp4",
    label: "Master MP4",
    blurb: "Full quality, with audio. The one to upload.",
    request: { format: "mp4", width: 1080, fps: 30, audio: true, quality: 85 },
  },
  {
    id: "web_loop_webm",
    label: "Web loop (WebM)",
    blurb: "Silent, small, for a page background. Preferred over GIF.",
    request: { format: "webm", width: 960, fps: 24, audio: false, quality: 60 },
  },
  {
    id: "web_loop_gif",
    label: "Web loop (GIF)",
    // 480px, not 640. At 640 the measured cost is ~3.8 MB/s on photographic
    // content, so even a 3-second loop lands near 11MB — the preset could not
    // produce a usable file. 480px roughly halves that.
    blurb: "Only where a real image file is required. Keep it to 2-3 seconds — the same clip as WebM is ~50x smaller.",
    request: { format: "gif", width: 480, fps: 12, audio: false },
  },
  {
    id: "preview_mp4",
    label: "Small preview",
    blurb: "Quick to send round for approval.",
    request: { format: "mp4", width: 540, fps: 24, audio: true, quality: 50 },
  },
];

export function getExportPreset(id: string): ExportPresetDef | undefined {
  return EXPORT_PRESETS.find((p) => p.id === id);
}

// ── Destination deliverables ────────────────────────────────────────────────
//
// One file per destination, made to that destination's row in
// destinationSpec.ts and then measured. The measurement is what is checked,
// not the request: an encode can miss its framerate or a master can run long,
// and a file that only looks right is refused at upload, after the work is done.

/** The encode for a destination's file: its canvas width and framerate, with audio. */
export function destinationExportRequest(d: DestinationSpec): ExportRequest {
  return { format: "mp4", width: d.canvas.width, fps: d.fps, audio: true, quality: 85 };
}

/** What ffprobe and ebur128 measured on a file. */
export interface MeasuredFile {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  sizeBytes: number;
  videoCodec: string | null;
  audioCodec: string | null;
  /** Integrated loudness, LUFS; null when the file has no audio to measure. */
  integratedLufs: number | null;
}

export type CheckedField = "duration" | "aspect" | "resolution" | "size" | "fps" | "codec" | "loudness";

export interface FieldMismatch {
  field: CheckedField;
  expected: string;
  actual: string;
}

// Container durations round to the frame; a 90.00 s short can probe as 90.02.
const DURATION_SLACK_S = 0.1;
// ebur128 reports silence as -70 LUFS: no programme to hold to a target.
const SILENCE_LUFS = -70;

/**
 * Every way `m` fails `d`, or [] when it is deliverable. `only` limits the
 * check to some fields, for the pre-flight on a master where only duration
 * and aspect are final.
 */
export function checkAgainstDestination(m: MeasuredFile, d: DestinationSpec, only?: CheckedField[]): FieldMismatch[] {
  const out: FieldMismatch[] = [];
  const want = (f: CheckedField) => !only || only.includes(f);
  const { min: lo, max: hi } = d.length;
  if (want("duration") && (m.durationSeconds < lo - DURATION_SLACK_S || m.durationSeconds > hi + DURATION_SLACK_S)) {
    out.push({ field: "duration", expected: `${lo}-${hi}s`, actual: `${m.durationSeconds.toFixed(2)}s` });
  }
  const [aw, ah] = d.aspect.split(":").map(Number);
  const aspectOk = m.width > 0 && m.height > 0 && Math.abs(m.width / m.height - aw / ah) < 0.01;
  if (want("aspect") && !aspectOk) {
    out.push({ field: "aspect", expected: d.aspect, actual: `${m.width}x${m.height}` });
  }
  if (want("resolution") && aspectOk && (m.width !== d.canvas.width || m.height !== d.canvas.height)) {
    out.push({ field: "resolution", expected: `${d.canvas.width}x${d.canvas.height}`, actual: `${m.width}x${m.height}` });
  }
  if (want("size") && m.sizeBytes > d.maxFileBytes) {
    out.push({ field: "size", expected: `<= ${d.maxFileBytes} bytes`, actual: `${m.sizeBytes} bytes` });
  }
  if (want("fps") && Math.abs(m.fps - d.fps) > 0.5) {
    out.push({ field: "fps", expected: String(d.fps), actual: m.fps.toFixed(2) });
  }
  if (want("codec")) {
    const audioOk = !m.audioCodec || m.audioCodec === d.audioCodec;
    if (m.videoCodec !== d.videoCodec || !audioOk) {
      out.push({ field: "codec", expected: `${d.videoCodec}/${d.audioCodec}`, actual: `${m.videoCodec ?? "none"}/${m.audioCodec ?? "none"}` });
    }
  }
  if (want("loudness") && m.integratedLufs !== null && m.integratedLufs > SILENCE_LUFS) {
    const { targetLufs, toleranceLu } = d.loudness;
    if (Math.abs(m.integratedLufs - targetLufs) > toleranceLu) {
      out.push({ field: "loudness", expected: `${targetLufs} ±${toleranceLu} LUFS`, actual: `${m.integratedLufs.toFixed(1)} LUFS` });
    }
  }
  return out;
}

export function describeMismatches(d: DestinationSpec, mismatches: FieldMismatch[]): string {
  return `Not deliverable to ${d.label}: ` +
    mismatches.map((m) => `${m.field} is ${m.actual}, needs ${m.expected}`).join("; ") + ".";
}
