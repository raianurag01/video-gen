import fs from "fs";
import path from "path";
import { spawnFfmpeg } from "../core/ffmpeg";
import { probeMedia } from "./mediaProbe";
import { EXPORT_PRESETS, getExportPreset, planExport, type ExportRequest } from "../pipeline/exportSpec";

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
