// Measures a mixed file's level in chosen windows, from its decoded samples.
// Shared by the music-mix test and the one-off re-mix of a live render.
import { spawnSync } from "child_process";
import { FFMPEG } from "../core/ffmpeg";

const RATE = 16_000;

/** The file's audio as mono float samples at RATE. */
export function decodeMono(file: string): Float32Array {
  const r = spawnSync(FFMPEG, ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"], {
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(r.stderr?.toString() || "decode failed");
  const buf = r.stdout;
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

/** RMS level, dBFS, of samples between `start` and `end` seconds. */
export function rmsDb(samples: Float32Array, start: number, end: number): number {
  const a = Math.max(0, Math.floor(start * RATE));
  const b = Math.min(samples.length, Math.floor(end * RATE));
  let sum = 0;
  for (let i = a; i < b; i++) sum += samples[i] * samples[i];
  return 10 * Math.log10(sum / Math.max(1, b - a) + 1e-12);
}

/** Mean of rmsDb over several windows, averaged in power. */
export function meanDb(samples: Float32Array, windows: Array<[number, number]>): number {
  const power = windows.map(([s, e]) => Math.pow(10, rmsDb(samples, s, e) / 10));
  return 10 * Math.log10(power.reduce((x, y) => x + y, 0) / power.length);
}

/**
 * Speech and gap windows found from a voice-only track: 100 ms frames at least
 * 20 dB under the loudest frame are gaps, and the middle of each gap run that
 * lasts 200 ms or more is measured, leaving the duck's release time out.
 */
export function findWindows(voice: Float32Array): { speech: Array<[number, number]>; gaps: Array<[number, number]> } {
  const frame = 0.1;
  const n = Math.floor(voice.length / RATE / frame);
  const levels = Array.from({ length: n }, (_, i) => rmsDb(voice, i * frame, (i + 1) * frame));
  const peak = Math.max(...levels);
  const speech: Array<[number, number]> = [];
  const gaps: Array<[number, number]> = [];
  let i = 0;
  while (i < n) {
    const quiet = levels[i] < peak - 20;
    let j = i;
    while (j < n && (levels[j] < peak - 20) === quiet) j++;
    const [s, e] = [i * frame, j * frame];
    if (quiet && e - s >= 0.2) gaps.push([s + (e - s) * 0.4, e - 0.05]);
    if (!quiet && e - s >= 0.4) speech.push([s + 0.1, e - 0.1]);
    i = j;
  }
  return { speech, gaps };
}
