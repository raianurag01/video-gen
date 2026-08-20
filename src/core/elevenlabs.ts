import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";

let client: ElevenLabsClient | null = null;

/**
 * Shared client factory for ElevenLabsClient.
 * Instantiates the client lazily using ELEVENLABS_API_KEY from environment.
 */
export function getElevenLabsClient(): ElevenLabsClient {
  if (!client) {
    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      throw new Error("ELEVENLABS_API_KEY environment variable is not set");
    }
    client = new ElevenLabsClient({ apiKey });
  }
  return client;
}
