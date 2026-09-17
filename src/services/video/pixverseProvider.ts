import { randomUUID } from "crypto";
import { logger } from "../../core/logger";
import {
  downloadTo, sleep, VideoDownloadError,
  type VideoProvider, type VideoRequest, type VideoResult,
} from "./provider";

// PixVerse Platform API: https://docs.platform.pixverse.ai/
//   POST /openapi/v2/video/text/generate  -> { Resp: { video_id } }
//   GET  /openapi/v2/video/result/{id}    -> { Resp: { status, url, ... } }
// Every request needs a fresh Ai-trace-id.

const BASE = () => (process.env.PIXVERSE_API_BASE ?? "https://app-api.pixverse.ai").replace(/\/$/, "");
const MODEL = () => process.env.PIXVERSE_MODEL ?? "v6";
const QUALITY = () => (process.env.PIXVERSE_QUALITY ?? "720p") as Quality;

type Quality = "360p" | "540p" | "720p" | "1080p";

/** Result status codes, from the platform docs. */
export const PIXVERSE_STATUS = { done: 1, generating: 5, deleted: 6, moderated: 7, failed: 8 } as const;

/**
 * v6 credits per second of video, without generated audio (the narration is
 * ours). Other models bill per clip and are not modelled; they are charged at
 * the dearest v6 rate so the cap errs high.
 */
const V6_CREDITS_PER_SECOND: Record<Quality, number> = { "360p": 5, "540p": 7, "720p": 9, "1080p": 18 };
const DEAREST_CREDITS_PER_SECOND = 23;

/**
 * "$1 = 5 videos (v6, 720p, 5s, no audio, with Starter pack)": 5 x 5s x 9 =
 * 225 credits for a dollar. Bigger packs are cheaper, so this errs high.
 */
export const PIXVERSE_USD_PER_CREDIT = 1 / 225;

export function pixverseKey(): string | undefined {
  // PIXVERSE6 is the name the key was first saved under.
  return process.env.PIXVERSE_API_KEY || process.env.PIXVERSE6 || undefined;
}

/** v6 takes any whole second from 1 to 15. */
export function pixverseDuration(seconds: number): number {
  return Math.min(15, Math.max(1, Math.round(seconds)));
}

export function pixverseCredits(model: string, quality: Quality, seconds: number): number {
  const perSecond = model === "v6" ? V6_CREDITS_PER_SECOND[quality] : DEAREST_CREDITS_PER_SECOND;
  return perSecond * seconds;
}

interface Envelope<T> {
  ErrCode: number;
  ErrMsg: string;
  Resp?: T;
}

async function call<T>(method: "GET" | "POST", pathname: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const key = pixverseKey();
  if (!key) throw new Error("PIXVERSE_API_KEY is not set");
  const res = await fetch(`${BASE()}${pathname}`, {
    method,
    headers: {
      "API-KEY": key,
      "Ai-trace-id": randomUUID(),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await res.text();
  let parsed: Envelope<T>;
  try {
    parsed = JSON.parse(text) as Envelope<T>;
  } catch {
    throw new Error(`PixVerse ${pathname} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || parsed.ErrCode !== 0 || !parsed.Resp) {
    throw new Error(`PixVerse ${pathname} failed (${res.status}, ErrCode ${parsed.ErrCode}): ${parsed.ErrMsg}`);
  }
  return parsed.Resp;
}

export class PixverseProvider implements VideoProvider {
  readonly id = "pixverse";

  constructor(private readonly opts: { pollMs?: number; maxWaitMs?: number } = {}) {}

  isConfigured(): boolean {
    return !!pixverseKey();
  }

  estimateUsd(seconds: number): number {
    return pixverseCredits(MODEL(), QUALITY(), pixverseDuration(seconds)) * PIXVERSE_USD_PER_CREDIT;
  }

  async generate(req: VideoRequest): Promise<VideoResult> {
    const model = MODEL();
    const quality = QUALITY();
    const duration = pixverseDuration(req.durationSeconds);

    const { video_id } = await call<{ video_id: number }>("POST", "/openapi/v2/video/text/generate", {
      model,
      prompt: req.prompt.slice(0, 5000),
      aspect_ratio: req.aspectRatio,
      duration,
      quality,
    }, req.signal);
    const requestId = String(video_id);
    logger.info({ requestId, model, quality, duration }, "PixVerse video submitted");

    const pollMs = this.opts.pollMs ?? 4000; // docs suggest polling every 3-5 s
    const deadline = Date.now() + (this.opts.maxWaitMs ?? 5 * 60_000);
    while (Date.now() < deadline) {
      await sleep(pollMs, req.signal);
      let r: { status: number; url?: string };
      try {
        r = await call("GET", `/openapi/v2/video/result/${video_id}`, undefined, req.signal);
      } catch (err) {
        if (req.signal?.aborted) throw err;
        logger.warn({ requestId, error: (err as Error).message }, "PixVerse poll failed; retrying");
        continue;
      }
      if (r.status === PIXVERSE_STATUS.generating) continue;
      if (r.status === PIXVERSE_STATUS.moderated) {
        // PixVerse refunds these credits, so nothing is charged.
        throw new Error(`PixVerse blocked video ${requestId} in content moderation; rephrase the prompt`);
      }
      if (r.status !== PIXVERSE_STATUS.done || !r.url) {
        throw new Error(`PixVerse video ${requestId} ended with status ${r.status}`);
      }

      const generated = {
        url: r.url,
        durationSeconds: duration,
        requestId,
        charge: {
          modelOrAction: "credits",
          unitsUsed: pixverseCredits(model, quality, duration),
          unitType: "credits" as const,
          metadata: { model, quality, duration, requestId },
        },
      };
      try {
        await downloadTo(r.url, req.outputPath, req.signal);
      } catch (err) {
        throw new VideoDownloadError((err as Error).message, generated);
      }
      return { ...generated, filePath: req.outputPath };
    }
    throw new Error(`PixVerse video ${requestId} timed out`);
  }
}
