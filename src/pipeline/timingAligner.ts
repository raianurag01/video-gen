import type { Script, SceneRow, ScriptMeta } from "../agents/scriptWriter";
import { probeMediaDuration } from "../core/ffmpeg";
import { logger } from "../core/logger";

/** One stretch of a paced track: a scene's speech, or the silence after it. */
export type PacedSegment = { kind: "speech"; index: number; seconds: number } | { kind: "pause"; seconds: number };

export interface PacedSpans {
  /** Where each scene's speech starts, in seconds from the top of the track. */
  starts: number[];
  total: number;
  /** The track in order; their seconds sum to `total`. */
  segments: PacedSegment[];
}

/**
 * The one pause rule for the timing chain: each scene's speech, then its pause
 * as real silence, except after the last scene, where there is nothing to
 * pause before. Every pause counts, however short. The timestamps written to
 * the script and the silence stitched into the voiceover both come from here,
 * so they cannot disagree.
 */
export function pacedSpans(durations: number[], pauses: number[]): PacedSpans {
  const starts: number[] = [];
  const segments: PacedSegment[] = [];
  let cursor = 0;
  durations.forEach((seconds, index) => {
    starts.push(cursor);
    segments.push({ kind: "speech", index, seconds });
    cursor += seconds;
    const pause = Math.max(0, pauses[index] ?? 0);
    if (index < durations.length - 1 && pause > 0) {
      segments.push({ kind: "pause", seconds: pause });
      cursor += pause;
    }
  });
  return { starts, total: cursor, segments };
}

export interface AlignedTiming {
  scenes: SceneRow[];
  meta: ScriptMeta;
  driftSeconds: number;
}

/**
 * Reconciles a script's WPM-*estimated* scene timestamps with the real, now-known duration of
 * each scene's synthesized audio clip. Before this ran anywhere, every downstream duration
 * (render cut points, meta.totalSeconds) stayed a WPM guess even after real TTS audio existed on
 * disk — this is the actual audio, measured, replacing that guess.
 *
 * Mirrors exactly how voice.ts's buildPacedConcatSegments stitches the real track: each scene's
 * real duration, plus its pauseAfter as a real silence gap (skipped after the final scene, since
 * there's nothing after it to pause before).
 */
export function alignSceneTimings(
  script: Script,
  sceneAudioPaths: string[],
  probeDuration: (path: string) => number = probeMediaDuration
): AlignedTiming {
  const realDurations = script.scenes.map((_, i) => {
    const p = sceneAudioPaths[i];
    const dur = p ? probeDuration(p) : 0;
    return dur > 0 ? dur : null;
  });

  // Fall back to the scene's own WPM-estimated span when its clip failed to probe, rather than
  // collapsing it to zero-length and corrupting every timestamp after it.
  const spans = script.scenes.map((scene, i) => realDurations[i] ?? (i + 1 < script.scenes.length
    ? Math.max(0.5, script.scenes[i + 1].visual.timestamp - scene.visual.timestamp)
    : Math.max(0.5, script.meta.totalSeconds - scene.visual.timestamp)));
  const paced = pacedSpans(spans, script.scenes.map((s) => s.audio.pauseAfter ?? 0));
  const cursor = paced.total;

  const scenes: SceneRow[] = script.scenes.map((scene, i) => {
    const timestamp = Math.round(paced.starts[i] * 100) / 100;

    return {
      ...scene,
      visual: { ...scene.visual, timestamp },
      audio: { ...scene.audio, timestamp },
    };
  });

  const speechSeconds = realDurations.reduce((sum: number, d, i) => sum + (d ?? 0), 0);
  const pauseSeconds = paced.segments.reduce((sum, s) => sum + (s.kind === "pause" ? s.seconds : 0), 0);
  const totalSeconds = Math.round(cursor * 10) / 10;

  const meta: ScriptMeta = {
    ...script.meta,
    speechSeconds: Math.round(speechSeconds * 10) / 10,
    pauseSeconds: Math.round(pauseSeconds * 10) / 10,
    totalSeconds,
  };

  const driftSeconds = Math.round((totalSeconds - script.meta.totalSeconds) * 10) / 10;
  if (Math.abs(driftSeconds) > 2) {
    logger.info(
      { estimated: script.meta.totalSeconds, real: totalSeconds, driftSeconds },
      "TimingAligner: real TTS audio drifted from WPM estimate by more than 2s"
    );
  }

  return { scenes, meta, driftSeconds };
}
