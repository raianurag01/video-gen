import fs from "fs";
import path from "path";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";

export class ElevenLabsService {
  private client: ElevenLabsClient;

  constructor() {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) throw new Error("ELEVENLABS_API_KEY is not set");
    this.client = new ElevenLabsClient({ apiKey });
  }

  async cloneUserVoice(sampleAudioPath: string, name: string): Promise<string> {
    const resolvedPath = path.resolve(sampleAudioPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Audio file not found: ${resolvedPath}`);
    }

    try {
      const response = await this.client.voices.ivc.create({
        name,
        files: [{ path: resolvedPath }],
      });
      const voiceId: string = (response as any).voice_id ?? (response as any).voiceId;
      if (!voiceId) throw new Error("No voice_id returned from IVC API");
      return voiceId;
    } catch (err) {
      throw new Error(`Voice cloning failed: ${(err as Error).message}`);
    }
  }

  async generateNarration(
    text: string,
    voiceId: string,
    outputPath: string
  ): Promise<{ audioFile: string; timestamps: unknown }> {
    const resolvedOutput = path.resolve(outputPath);
    const dir = path.dirname(resolvedOutput);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    let response: unknown;
    try {
      response = await this.client.textToSpeech.convertWithTimestamps(voiceId, {
        text,
        modelId: "eleven_v3",
        outputFormat: "mp3_44100_128",
      });
    } catch (err) {
      throw new Error(`ElevenLabs TTS failed: ${(err as Error).message}`);
    }

    const raw = response as {
      audio_base64?: string;
      audioBase64?: string;
      alignment?: unknown;
      normalized_alignment?: unknown;
    };

    const audioBase64 = raw.audio_base64 ?? raw.audioBase64;
    if (!audioBase64) {
      throw new Error("No audio_base64 in TTS response");
    }

    fs.writeFileSync(resolvedOutput, Buffer.from(audioBase64, "base64"));

    const timestamps = raw.alignment ?? raw.normalized_alignment ?? null;

    return { audioFile: resolvedOutput, timestamps };
  }
}
