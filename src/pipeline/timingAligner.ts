import type { Script, SceneRow, ScriptMeta } from "../agents/scriptWriter";
import { probeMediaDuration } from "../core/ffmpeg";
import { logger } from "../core/logger";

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
export function alignSceneTimings(script: Script, sceneAudioPaths: string[]): AlignedTiming {
  const realDurations = script.scenes.map((_, i) => {
    const p = sceneAudioPaths[i];
    const dur = p ? probeMediaDuration(p) : 0;
    return dur > 0 ? dur : null;
  });

  let cursor = 0;
  const scenes: SceneRow[] = script.scenes.map((scene, i) => {
    const timestamp = Math.round(cursor * 100) / 100;
    const real = realDurations[i];
    // Fall back to the scene's own WPM-estimated span when its clip failed to probe, rather than
    // collapsing it to zero-length and corrupting every timestamp after it.
    const fallbackSpan = i + 1 < script.scenes.length
      ? Math.max(0.5, script.scenes[i + 1].visual.timestamp - scene.visual.timestamp)
      : Math.max(0.5, script.meta.totalSeconds - scene.visual.timestamp);
    const span = real ?? fallbackSpan;

    cursor += span;
    if (i < script.scenes.length - 1) cursor += scene.audio.pauseAfter ?? 0;

    return {
      ...scene,
      visual: { ...scene.visual, timestamp },
      audio: { ...scene.audio, timestamp },
    };
  });

  const speechSeconds = realDurations.reduce((sum: number, d, i) => sum + (d ?? 0), 0);
  const pauseSeconds = script.scenes.slice(0, -1).reduce((sum, s) => sum + (s.audio.pauseAfter ?? 0), 0);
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
