import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { FFMPEG, spawnFfmpeg } from "../core/ffmpeg";
import { probeMedia } from "./mediaProbe";
import {
  EXPORT_PRESETS, getExportPreset, planExport, destinationExportRequest, checkAgainstDestination, describeMismatches,
  type ExportRequest, type MeasuredFile, type FieldMismatch,
} from "../pipeline/exportSpec";
import { DESTINATIONS, type Destination } from "../pipeline/destinationSpec";

export interface ExportedFile {
  presetId: string;
  label: string;
  file: string;
  sizeBytes: number;
  width: number;
  height: number;
  durationSeconds: number;
  describe: string;
  notes: string[];
}

/**
 * Renders one master into the requested deliverables.
 *
 * Deliberately a TRANSCODE of an existing master rather than a re-render of the
 * timeline. Every preset here changes only resolution, framerate and container,
 * none of which need the timeline back — so a second deliverable costs seconds
 * instead of the minutes a re-render would. The one thing this cannot do is
 * change the ASPECT RATIO: reframing 9:16 into 16:9 is a composition decision,
 * not a scale, and squeezing or letterboxing it would be worse than refusing.
 * A different aspect means re-rendering the timeline at that canvas.
 */
export async function exportMaster(
  masterPath: string,
  outDir: string,
  presetIds: string[],
  signal?: AbortSignal
): Promise<ExportedFile[]> {
  const src = path.resolve(masterPath);
  if (!fs.existsSync(src)) throw new Error(`master not found: ${src}`);
  fs.mkdirSync(outDir, { recursive: true });

  const results: ExportedFile[] = [];
  for (const id of presetIds) {
    const preset = getExportPreset(id);
    if (!preset) throw new Error(`unknown export preset '${id}' — try: ${EXPORT_PRESETS.map((p) => p.id).join(", ")}`);
    results.push(await runOne(src, outDir, id, preset.label, preset.request, signal));
  }
  return results;
}

/** A one-off export that is not one of the offered presets. */
export async function exportCustom(
  masterPath: string,
  outDir: string,
  request: ExportRequest,
  signal?: AbortSignal
): Promise<ExportedFile> {
  const src = path.resolve(masterPath);
  if (!fs.existsSync(src)) throw new Error(`master not found: ${src}`);
  fs.mkdirSync(outDir, { recursive: true });
  return runOne(src, outDir, "custom", "Custom", request, signal);
}

async function runOne(
  src: string,
  outDir: string,
  presetId: string,
  label: string,
  request: ExportRequest,
  signal?: AbortSignal
): Promise<ExportedFile> {
  const stem = path.join(path.resolve(outDir), presetId);
  // Measured, so the GIF size warning is based on this master rather than a guess.
  const sourceSeconds = probeMedia(src).durationSeconds || undefined;
  const planned = planExport({ sourceSeconds, ...request }, src, `${stem}${extensionFor(request)}`);
  const out = `${stem}${planned.extension}`;

  await spawnFfmpeg(planned.args, signal);
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
    throw new Error(`export '${presetId}' produced no file`);
  }

  // Probed rather than assumed. A GIF in particular does not always end up at
  // the framerate or frame count asked for, and reporting the request back as
  // though it were the result is how a wrong file passes for a right one.
  const m = probeMedia(out);
  return {
    presetId,
    label,
    file: out,
    sizeBytes: fs.statSync(out).size,
    width: m.width,
    height: m.height,
    durationSeconds: m.durationSeconds || m.videoDurationSeconds,
    describe: planned.describe,
    notes: planned.notes,
  };
}

/** The extension planExport will choose, needed before it is called. */
function extensionFor(request: ExportRequest): string {
  return request.format === "gif" ? ".gif" : request.format === "webm" ? ".webm" : ".mp4";
}

/** A file that would be refused where it is going. `statusCode` makes the error handler answer 422. */
export class DestinationMismatchError extends Error {
  readonly statusCode = 422;
  constructor(readonly destination: Destination, readonly mismatches: FieldMismatch[]) {
    super(describeMismatches(DESTINATIONS[destination], mismatches));
    this.name = "DestinationMismatchError";
  }
}

/** Integrated loudness (LUFS) by ffmpeg's ebur128, or null when there is no audio. */
export function measureIntegratedLoudness(file: string): number | null {
  const r = spawnSync(FFMPEG, ["-hide_banner", "-nostats", "-i", path.resolve(file), "-map", "0:a:0?", "-af", "ebur128", "-f", "null", "-"], { stdio: "pipe" });
  // The summary comes last; earlier lines carry running values.
  const matches = [...(r.stderr?.toString() ?? "").matchAll(/^\s*I:\s+(-?\d+(?:\.\d+)?) LUFS/gm)];
  return matches.length ? Number(matches[matches.length - 1][1]) : null;
}

export function measureFile(file: string, opts: { loudness?: boolean } = {}): MeasuredFile {
  const m = probeMedia(file);
  return {
    durationSeconds: m.durationSeconds || m.videoDurationSeconds,
    width: m.width,
    height: m.height,
    fps: m.fps,
    sizeBytes: fs.statSync(file).size,
    videoCodec: m.videoCodec,
    audioCodec: m.audioCodec,
    // ebur128 decodes the whole track, so it is skipped where nothing reads it.
    integratedLufs: m.hasAudio && opts.loudness !== false ? measureIntegratedLoudness(file) : null,
  };
}

export interface DestinationFile extends ExportedFile {
  destination: Destination;
  measured: MeasuredFile;
}

/**
 * The one file for a destination: encoded to its row, measured, and refused
 * (DestinationMismatchError, naming each failing field) unless every
 * measurement fits. A refused file is deleted, so the pack never holds one.
 *
 * The master is checked first for what a transcode cannot change, its length
 * and its aspect, so a master that can never fit costs no encode.
 */
export async function exportForDestination(
  masterPath: string,
  outDir: string,
  destination: Destination,
  signal?: AbortSignal
): Promise<DestinationFile> {
  const d = DESTINATIONS[destination];
  const src = path.resolve(masterPath);
  if (!fs.existsSync(src)) throw new Error(`master not found: ${src}`);
  const preflight = checkAgainstDestination(measureFile(src, { loudness: false }), d, ["duration", "aspect"]);
  if (preflight.length) throw new DestinationMismatchError(destination, preflight);

  fs.mkdirSync(outDir, { recursive: true });
  const file = await runOne(src, outDir, destination, d.label, destinationExportRequest(d), signal);
  const measured = measureFile(file.file);
  const mismatches = checkAgainstDestination(measured, d);
  if (mismatches.length) {
    fs.rmSync(file.file, { force: true });
    throw new DestinationMismatchError(destination, mismatches);
  }
  return { ...file, destination, measured };
}
