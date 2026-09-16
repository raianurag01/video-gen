import fs from "fs";
import { spawnSync, spawn } from "child_process";
import { logger } from "./logger";

const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";

export { FFMPEG, FFPROBE };

/**
 * Probes the duration of a media file in seconds using ffprobe.
 * Returns 0 on any failure or if the duration cannot be read.
 */
export function probeMediaDuration(filePath: string): number {
  try {
    const result = spawnSync(FFPROBE, [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      filePath,
    ], { stdio: "pipe" });
    return parseFloat(result.stdout?.toString().trim()) || 0;
  } catch {
    return 0;
  }
}

/**
 * Spawns an ffmpeg process asynchronously with the given arguments.
 * Rejects with an error if the process fails or exits with a non-zero status.
 */
export function spawnFfmpeg(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args, { stdio: "pipe", signal });
    const stderr: Buffer[] = [];
    proc.stderr?.on("data", (c: Buffer) => stderr.push(c));
    proc.on("error", (err) => reject(new Error(`ffmpeg error: ${err.message}`)));
    proc.on("close", (code) => {
      const stderrText = Buffer.concat(stderr).toString();
      if (code === 0 || code === null) {
        resolve(stderrText);
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${stderrText.slice(-300)}`));
      }
    });
  });
}

/**
 * Spawns ffmpeg reading raw frames from stdin (image2pipe). Returns a writer
 * that respects backpressure — a frame-locked render pushes frames faster than
 * x264 consumes them, and ignoring the drain signal buffers the entire video in
 * memory before ffmpeg ever catches up.
 */
export function spawnFfmpegPiped(args: string[], signal?: AbortSignal): {
  write: (chunk: Buffer) => Promise<void>;
  end: () => Promise<string>;
} {
  const proc = spawn(FFMPEG, args, { stdio: ["pipe", "pipe", "pipe"], signal });
  const stderr: Buffer[] = [];
  proc.stderr?.on("data", (c: Buffer) => stderr.push(c));

  let failure: Error | null = null;
  proc.on("error", (err) => { failure = new Error(`ffmpeg error: ${err.message}`); });
  // Without this, an ffmpeg that dies mid-stream surfaces as an unhandled EPIPE
  // on the next frame write instead of the real error.
  proc.stdin?.on("error", () => { /* reported via the close handler below */ });

  const closed = new Promise<string>((resolve, reject) => {
    proc.on("close", (code) => {
      const text = Buffer.concat(stderr).toString();
      if (failure) { reject(failure); return; }
      if (code === 0 || code === null) resolve(text);
      else reject(new Error(`ffmpeg exited ${code}: ${text.slice(-400)}`));
    });
  });

  return {
    write(chunk: Buffer): Promise<void> {
      if (failure) return Promise.reject(failure);
      return new Promise<void>((resolve, reject) => {
        const ok = proc.stdin!.write(chunk, (err) => { if (err) reject(err); });
        if (ok) resolve();
        else proc.stdin!.once("drain", () => resolve());
      });
    },
    end(): Promise<string> {
      proc.stdin?.end();
      return closed;
    },
  };
}

/**
 * Duration of a file's VIDEO stream, which is not always the container's.
 * Returns 0 when there is no video stream or ffprobe cannot say.
 */
export function probeVideoStreamDuration(filePath: string): number {
  try {
    const res = spawnSync(FFPROBE, [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=duration", "-of", "csv=p=0", filePath,
    ], { stdio: "pipe" });

    // Parse the first numeric token rather than the whole string.
    //
    // `csv=p=0` does not always emit a bare number: on the per-scene chunks
    // ffprobe returns "1.566667," — with a trailing separator — while on the
    // concatenated render it returns "4.400000". Number("1.566667,") is NaN, so
    // the old `Number(...) || 0` reported ZERO for every chunk.
    //
    // That was expensive in two directions at once. Callers using this to size
    // a filter graph silently fell back to the container duration, and the
    // renderer's own "did the filter chain drop content" assertion is guarded by
    // `actual > 0` — so on any file where this hiccuped, the safety check that
    // exists to catch a truncated render quietly did not run.
    const raw = res.stdout?.toString() ?? "";
    const match = raw.match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) || 0 : 0;
  } catch {
    return 0;
  }
}

const MIN_CHUNK_BYTES = 10 * 1024;

/** Throws when an encode produced nothing, or too little to be a real video. */
export function assertChunkOutput(outputPath: string, ffmpegStderr = ""): void {
  const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
  if (size === 0) {
    logger.error({ stderr: ffmpegStderr }, "ffmpeg scene encode failed");
    throw new Error("FFmpeg generated an empty 0-byte video container.");
  }
  if (size < MIN_CHUNK_BYTES) {
    logger.error({ stderr: ffmpegStderr }, "ffmpeg scene output too small");
    throw new Error(`FFmpeg chunk '${outputPath}' is suspiciously small (${size} bytes) — halting.`);
  }
}
