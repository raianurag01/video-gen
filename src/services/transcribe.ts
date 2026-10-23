import fs from "fs";
import path from "path";
import { getElevenLabsClient } from "../core/elevenlabs";
import { normalizeElevenLabsTranscript, type Transcript } from "../pipeline/transcript";
import { extractAudioTrack } from "./mediaProbe";
import { logger } from "../core/logger";
import { transcribeWithXai, isXaiConfigured } from "./xai";
import { spend, ESTIMATE } from "../core/budgetGuard";
import { probeMediaDuration } from "../core/ffmpeg";

export type TranscriptionProvider = "xai" | "elevenlabs";

/**
 * Which service transcribes. xAI is the default: it returns word-level timings
 * in the same call at roughly Rs 8.65/hour, against ElevenLabs' materially
 * higher rate for the same job. Override with TRANSCRIBE_PROVIDER.
 */
export function resolveTranscriptionProvider(explicit?: TranscriptionProvider): TranscriptionProvider {
  const choice = explicit ?? (process.env.TRANSCRIBE_PROVIDER as TranscriptionProvider | undefined);
  if (choice === "elevenlabs") return "elevenlabs";
  if (choice === "xai") return "xai";
  return isXaiConfigured() ? "xai" : "elevenlabs";
}

/**
 * Transcribes a media file to word-level timings (plus speaker labels when
 * diarization is on), via ElevenLabs Scribe.
 *
 * Video is stripped to a mono 16k audio track first — uploading a multi-hundred-
 * megabyte video to a speech API is slow, occasionally rejected on size, and
 * gains nothing.
 */
export interface TranscribeOptions {
  workDir: string;
  diarize?: boolean;
  languageCode?: string;
  modelId?: string;
  signal?: AbortSignal;
  provider?: TranscriptionProvider;
  /** Charges this draft's budget; omitted still enforces the DAILY cap. */
  draftId?: string;
}

export async function transcribeMedia(
  srcPath: string,
  opts: TranscribeOptions
): Promise<Transcript> {
  // Gated: transcription is billed per minute, so a long upload is the single
  // largest unbounded charge a user can trigger with one click.
  const seconds = probeMediaDuration(srcPath) || 0;
  const provider = resolveTranscriptionProvider(opts.provider);
  return spend("transcribe", opts.draftId, ESTIMATE.transcribe(seconds), () =>
    transcribeUnguarded(srcPath, { ...opts, provider }),
    () => ({
      agentName: "system", provider, action: "transcribe",
      modelOrAction: "stt", unitsUsed: Math.max(1, Math.round(seconds)), unitType: "seconds",
    }));
}

async function transcribeUnguarded(
  srcPath: string,
  opts: TranscribeOptions
): Promise<Transcript> {
  if (resolveTranscriptionProvider(opts.provider) === "xai") {
    return transcribeWithXai(srcPath, { workDir: opts.workDir, signal: opts.signal });
  }

  const resolved = path.resolve(srcPath);
  if (!fs.existsSync(resolved)) throw new Error(`transcribe: file not found ${resolved}`);

  const isAudioAlready = /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(resolved);
  const audioPath = isAudioAlready
    ? resolved
    : await extractAudioTrack(resolved, path.join(opts.workDir, "transcribe_audio.mp3"), opts.signal);

  logger.info({ src: path.basename(resolved), diarize: !!opts.diarize }, "Transcribing media");

  const raw = await getElevenLabsClient().speechToText.convert({
    file: fs.createReadStream(audioPath) as unknown as Blob,
    modelId: opts.modelId ?? "scribe_v1",
    diarize: opts.diarize ?? true,
    ...(opts.languageCode ? { languageCode: opts.languageCode } : {}),
  } as never);

  const transcript = normalizeElevenLabsTranscript(raw);
  logger.info(
    { words: transcript.words.length, duration: transcript.durationSeconds, language: transcript.language },
    "Transcription complete"
  );
  return transcript;
}
