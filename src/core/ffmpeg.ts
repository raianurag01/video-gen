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
    let failure: Error | null = null;
    proc.on("error", (err) => {
      failure = new Error(`ffmpeg error: ${err.message}`);
      // A process that never started has no close to wait for. One that did
      // (an abort) is still holding its output file until it exits.
      if (proc.pid === undefined) reject(failure);
    });
    proc.on("close", (code, killSignal) => {
      const stderrText = Buffer.concat(stderr).toString();
      if (failure) {
        reject(failure);
      } else if (code === 0) {
        resolve(stderrText);
      } else if (code === null) {
        // Killed by a signal: whatever it wrote is a truncated file, not a result.
        reject(new Error(`ffmpeg killed by ${killSignal ?? "signal"}: ${stderrText.slice(-300)}`));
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
    proc.on("close", (code, killSignal) => {
      const text = Buffer.concat(stderr).toString();
      if (failure) { reject(failure); return; }
      if (code === 0) resolve(text);
      else if (code === null) reject(new Error(`ffmpeg killed by ${killSignal ?? "signal"}: ${text.slice(-400)}`));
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

/** Where an encode writes before it is known to be complete. */
export function chunkPartPath(outputPath: string): string {
  return `${outputPath}.part.mp4`;
}

/**
 * Runs `encode` against a scratch path and only moves the result to
 * `outputPath` once it passes assertChunkOutput. The render cache treats any
 * file at a chunk path as finished, so an interrupted encode must never leave
 * one there.
 */
export async function writeChunkAtomically(
  outputPath: string,
  encode: (partPath: string) => Promise<string | void>
): Promise<void> {
  const partPath = chunkPartPath(outputPath);
  try { fs.rmSync(partPath, { force: true }); } catch { /* stale scratch */ }
  try {
    const stderr = await encode(partPath);
    assertChunkOutput(partPath, typeof stderr === "string" ? stderr : "");
    fs.renameSync(partPath, outputPath);
  } catch (err) {
    try { fs.rmSync(partPath, { force: true }); } catch { /* scratch */ }
    throw err;
  }
}
