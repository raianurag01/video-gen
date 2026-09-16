import fs from "fs";
import path from "path";
import crypto from "crypto";
import { getElevenLabsClient } from "../core/elevenlabs";
import { logger } from "../core/logger";



const CACHE_DIR = path.resolve(__dirname, "../../assets/music-cache");
const MIN_MS = 3000;
const MAX_MS = 600000; // ElevenLabs compose bounds

// Composes a bespoke instrumental track for a video via ElevenLabs Music,
// sized to the video's runtime, cached by a hash of (prompt + length) so
// re-renders don't re-pay. `forceInstrumental` guarantees no lyrics under the
// narration. Returns the mp3 path, or null on any failure (no key, API error)
// so the render can proceed music-less rather than break.
export async function composeScore(prompt: string, durationMs: number, draftId?: string): Promise<string | null> {
  if (!process.env.ELEVENLABS_API_KEY) return null;

  const lengthMs = Math.min(MAX_MS, Math.max(MIN_MS, Math.round(durationMs)));
  const hash = crypto.createHash("sha1").update(`${prompt}::${lengthMs}`).digest("hex").slice(0, 16);
  const cacheFile = path.join(CACHE_DIR, `${hash}.mp3`);
  if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) return cacheFile;

  try {
    const stream = await getElevenLabsClient().music.compose({
      prompt,
      musicLengthMs: lengthMs,
      forceInstrumental: true,
      outputFormat: "mp3_44100_128",
    });

    const chunks: Buffer[] = [];
    // The SDK returns a web ReadableStream<Uint8Array>.
    const s = stream as unknown as ReadableStream<Uint8Array> & AsyncIterable<Uint8Array>;
    if (typeof (s as ReadableStream<Uint8Array>).getReader === "function") {
      const reader = (s as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(Buffer.from(value));
      }
    } else {
      for await (const c of s) chunks.push(Buffer.from(c));
    }

    const buf = Buffer.concat(chunks);
    if (buf.length === 0) return null;
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile, buf);

    try {
      const { financialLedger } = require("../core/financialLedger");
      financialLedger.record({
        draftId,
        agentName: "styleDirector",
        provider: "elevenlabs",
        action: "compose_score",
        modelOrAction: "music",
        unitsUsed: 1,
        unitType: "requests",
      });
    } catch {}

    return cacheFile;
  } catch (err) {
    logger.error({ error: (err as Error).message }, "Music compose failed");
    return null;
  }
}
