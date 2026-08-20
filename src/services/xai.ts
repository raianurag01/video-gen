import fs from "fs";
import path from "path";
import { logger } from "../core/logger";
import { normalizeXaiTranscript, type Transcript } from "../pipeline/transcript";
import { extractAudioTrack } from "./mediaProbe";
import { pricingCatalog, inr } from "../core/pricingCatalog";

// ─────────────────────────────────────────────────────────────────────────────
// xAI (Grok) client — speech-to-text and text-to-speech.
//
// Both endpoints were probed against the live API before this was written,
// because the docs describe the capabilities without specifying the request or
// response shapes. What was verified:
//
//   STT  POST /v1/stt   multipart, field `file`
//        -> { text, language, duration, words: [{ text, start, end }] }
//        Word-level timestamps come back BY DEFAULT. None of the parameters
//        that would plausibly enable them (response_format=verbose_json,
//        timestamp_granularities[], timestamps=word) change the output — they
//        are accepted and ignored. So we send none of them.
//
//   TTS  POST /v1/tts   JSON { text, voice_id, language }
//        -> raw audio/mpeg bytes, NOT JSON and not base64.
//
// Pricing at the time of writing: STT about Rs 8.65/hour, TTS about Rs 1.30 per
// 1,000 characters — roughly a tenth of the ElevenLabs rate for narration.
// ─────────────────────────────────────────────────────────────────────────────

const XAI_BASE = process.env.XAI_API_BASE ?? "https://api.x.ai/v1";

function apiKey(): string {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new Error("XAI_API_KEY is not set");
  return key;
}

export function isXaiConfigured(): boolean {
  return !!process.env.XAI_API_KEY;
}

// ── Speech to text ──────────────────────────────────────────────────────────

export interface XaiTranscribeOptions {
  /** Scratch directory for the extracted audio track when given a video. */
  workDir: string;
  signal?: AbortSignal;
}

/**
 * Transcribes media to word-level timings.
 *
 * Video is stripped to a mono 16k audio track first — uploading a multi-hundred
 * megabyte video to a speech endpoint is slow and gains nothing.
 */
export async function transcribeWithXai(
  srcPath: string,
  opts: XaiTranscribeOptions
): Promise<Transcript> {
  const resolved = path.resolve(srcPath);
  if (!fs.existsSync(resolved)) throw new Error(`transcribe: file not found ${resolved}`);

  const isAudio = /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(resolved);
  const audioPath = isAudio
    ? resolved
    : await extractAudioTrack(resolved, path.join(opts.workDir, "xai_stt_audio.mp3"), opts.signal);

  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(audioPath)]), path.basename(audioPath));

  const res = await fetch(`${XAI_BASE}/stt`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey()}` },
    body: form,
    signal: opts.signal,
  });

  if (!res.ok) {
    throw new Error(`xAI STT failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }

  const transcript = normalizeXaiTranscript(await res.json());
  const { costInr } = pricingCatalog.calculateCost("xai", "stt", transcript.durationSeconds);

  logger.info(
    {
      words: transcript.words.length,
      duration: transcript.durationSeconds,
      language: transcript.language,
      cost: inr(costInr),
    },
    "xAI transcription complete"
  );

  return transcript;
}

// ── Text to speech ──────────────────────────────────────────────────────────

export interface XaiSpeechOptions {
  /** Built-in voice name, or a voice_id returned by voice cloning. */
  voiceId?: string;
  language?: string;
  signal?: AbortSignal;
}

/**
 * Synthesises speech to an mp3 on disk. Returns the path plus what it cost, so
 * a caller can attribute spend per scene rather than discovering it on a bill.
 */
export async function synthesizeWithXai(
  text: string,
  outputPath: string,
  opts: XaiSpeechOptions = {}
): Promise<{ path: string; characters: number; costInr: number }> {
  if (!text.trim()) throw new Error("xAI TTS: nothing to synthesize");

  const res = await fetch(`${XAI_BASE}/tts`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      voice_id: opts.voiceId ?? process.env.XAI_VOICE_ID ?? "eve",
      language: opts.language ?? "en",
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    throw new Error(`xAI TTS failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPath, Buffer.from(await res.arrayBuffer()));

  const { costInr } = pricingCatalog.calculateCost("xai", "tts", text.length);
  logger.info({ characters: text.length, cost: inr(costInr), out: path.basename(outputPath) }, "xAI TTS complete");

  return { path: outputPath, characters: text.length, costInr };
}

/**
 * Word timings for GENERATED narration.
 *
 * The stages need per-word timings to drive karaoke subtitles. ElevenLabs
 * returns character alignment alongside the audio; xAI's TTS does not return
 * timings at all. So the audio is synthesised, then transcribed back to recover
 * them — which costs about 0.2 paise per minute and is therefore not worth
 * engineering around.
 *
 * The recovered words come from what was actually SPOKEN, which is arguably
 * better than aligning against the input text: if the model renders "40%" as
 * "forty percent", the timings match what a viewer hears.
 */
export async function synthesizeWithTimings(
  text: string,
  outputPath: string,
  opts: XaiSpeechOptions & { workDir: string }
): Promise<{ path: string; transcript: Transcript; costInr: number }> {
  const speech = await synthesizeWithXai(text, outputPath, opts);
  const transcript = await transcribeWithXai(outputPath, { workDir: opts.workDir, signal: opts.signal });
  const { costInr: sttCost } = pricingCatalog.calculateCost("xai", "stt", transcript.durationSeconds);
  return { path: speech.path, transcript, costInr: speech.costInr + sttCost };
}
