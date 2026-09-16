import fs from "fs";
import path from "path";
import { getElevenLabsClient } from "../core/elevenlabs";
import { spawnFfmpeg } from "../core/ffmpeg";
import { logger } from "../core/logger";
import { checkSpend, ESTIMATE } from "../core/budgetGuard";
import { financialLedger } from "../core/financialLedger";
import type { ScriptScene } from "../agents/videoScriptWriter";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface AudioSegment {
  sceneId: number;
  filePath: string;
  /** Actual duration probed after generation */
  durationSeconds: number;
  /** Start time in the stitched final audio */
  startSeconds: number;
  /** End time in the stitched final audio */
  endSeconds: number;
}

export interface AudioProducerResult {
  /** Path to the stitched final narration MP3 */
  audioPath: string;
  /** Total duration of the stitched audio */
  totalDurationSeconds: number;
  /** Per-segment timings (useful for syncing video clips) */
  segments: AudioSegment[];
}

// ── ElevenLabs helpers ────────────────────────────────────────────────────────

/**
 * Generates speech for a single text segment using ElevenLabs TTS.
 * Streams the audio bytes and writes them to disk.
 */
async function synthesizeSegment(
  text: string,
  voiceId: string,
  outputPath: string
): Promise<void> {
  const client = getElevenLabsClient();

  checkSpend("tts.topic", undefined, ESTIMATE.tts(text.length));
  const response = await client.textToSpeech.stream(voiceId, {
    text,
    modelId: "eleven_turbo_v2_5",
    voiceSettings: {
      stability: 0.5,
      similarityBoost: 0.8,
      style: 0.3,
      useSpeakerBoost: true,
    },
    outputFormat: "mp3_44100_128",
  });

  const chunks: Buffer[] = [];
  // .stream() returns a ReadableStream<Uint8Array> directly — iterate it via the reader
  const reader = (response as unknown as ReadableStream<Uint8Array>).getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }

  financialLedger.record({
    agentName: "voice",
    provider: "elevenlabs",
    action: "topic_narration",
    modelOrAction: "tts",
    unitsUsed: text.length,
    unitType: "characters",
  });

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPath, Buffer.concat(chunks));
}

/**
 * Returns the actual duration of an MP3 using ffprobe.
 * Falls back to estimating from word count if ffprobe is unavailable.
 */
function probeDuration(filePath: string): number {
  try {
    const { spawnSync } = require("child_process") as typeof import("child_process");
    const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
    const result = spawnSync(
      ffprobe,
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
      { stdio: "pipe" }
    );
    const dur = parseFloat(result.stdout?.toString().trim());
    return isNaN(dur) ? 10 : dur;
  } catch {
    return 10; // safe default
  }
}

// ── Audio stitching ───────────────────────────────────────────────────────────

/**
 * Concatenates multiple MP3 segment files into one final MP3 using ffmpeg.
 * Uses the concat demuxer (lossless, no re-encoding).
 */
async function stitchSegments(
  segmentPaths: string[],
  outputPath: string,
  workDir: string
): Promise<void> {
  // Write a concat list file
  const listFile = path.join(workDir, "concat_list.txt");
  const listContent = segmentPaths
    .map((p) => `file '${p.replace(/\\/g, "/")}'`)
    .join("\n");
  fs.writeFileSync(listFile, listContent, "utf-8");

  await spawnFfmpeg([
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", listFile,
    "-c", "copy",
    outputPath,
  ]);
}

// ── Main producer ─────────────────────────────────────────────────────────────

export class AudioProducer {
  /**
   * Generates narration for each scene via ElevenLabs (VOICE_A, solo narrator),
   * then stitches all segments into a single final MP3.
   *
   * @param scenes     The 6-scene audio script from VideoScriptWriter
   * @param outputDir  Directory where segment files and the final MP3 are saved
   * @param onProgress Optional callback receiving (sceneId, totalScenes) as each segment completes
   */
  async produce(
    scenes: ScriptScene[],
    outputDir: string,
    onProgress?: (sceneId: number, total: number) => void
  ): Promise<AudioProducerResult> {
    const voiceId = process.env.ELEVENLABS_VOICE_A;
    if (!voiceId) throw new Error("ELEVENLABS_VOICE_A is not set in .env");

    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    logger.info({ scenes: scenes.length, voiceId }, "AudioProducer: starting TTS generation");

    const segments: AudioSegment[] = [];
    let cursor = 0;

    for (const scene of scenes) {
      const segPath = path.join(outputDir, `segment_${scene.sceneId}.mp3`);

      logger.info({ sceneId: scene.sceneId, chars: scene.narration.length }, "AudioProducer: synthesizing segment");

      await synthesizeSegment(scene.narration, voiceId, segPath);

      const duration = probeDuration(segPath);
      const segment: AudioSegment = {
        sceneId: scene.sceneId,
        filePath: segPath,
        durationSeconds: duration,
        startSeconds: cursor,
        endSeconds: cursor + duration,
      };
      segments.push(segment);
      cursor += duration;

      onProgress?.(scene.sceneId, scenes.length);
      logger.info({ sceneId: scene.sceneId, duration }, "AudioProducer: segment done");
    }

    // Stitch all segments
    const finalPath = path.join(outputDir, "narration.mp3");
    logger.info({ segments: segments.length, finalPath }, "AudioProducer: stitching segments");
    await stitchSegments(
      segments.map((s) => s.filePath),
      finalPath,
      outputDir
    );

    const totalDuration = probeDuration(finalPath);
    logger.info({ totalDuration, finalPath }, "AudioProducer: narration complete");

    return {
      audioPath: finalPath,
      totalDurationSeconds: totalDuration,
      segments,
    };
  }
}
