import fs from "fs";
import path from "path";
import type { FinancialTransactionInput } from "../../core/financialLedger";

/**
 * One AI text-to-video backend (xAI, PixVerse, ...).
 *
 * A provider only talks to its API. Gating, ledger records and the choice of
 * provider live in generateVideoClip (clipGenerator.ts), so a new provider
 * cannot forget any of them.
 */
export interface VideoProvider {
  readonly id: string;
  isConfigured(): boolean;
  /** Pessimistic pre-flight cost of a clip this long, in USD. */
  estimateUsd(seconds: number): number;
  generate(req: VideoRequest): Promise<VideoResult>;
}

export type VideoAspectRatio = "9:16" | "16:9" | "1:1";

export interface VideoRequest {
  prompt: string;
  aspectRatio: VideoAspectRatio;
  /** What the scene needs. A provider may round it to what it supports. */
  durationSeconds: number;
  outputPath: string;
  signal?: AbortSignal;
}

export interface VideoResult {
  filePath: string;
  url: string;
  durationSeconds: number;
  requestId: string;
  /**
   * What to write to the ledger. Returned rather than recorded by the provider,
   * because it must be recorded even when the download afterwards fails: the
   * clip was billed once it was generated.
   */
  charge: Pick<FinancialTransactionInput, "modelOrAction" | "unitsUsed" | "unitType" | "metadata">;
}

/** A video that was generated (and billed) but could not be fetched. */
export class VideoDownloadError extends Error {
  constructor(message: string, readonly generated: Omit<VideoResult, "filePath">) {
    super(message);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Video generation cancelled"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("Video generation cancelled"));
    }, { once: true });
  });
}

export async function downloadTo(url: string, outputPath: string, signal?: AbortSignal): Promise<void> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Failed to download video (${res.status})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error("Downloaded video is empty");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, bytes);
}
