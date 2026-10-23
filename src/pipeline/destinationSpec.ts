// Single source of truth for "where is this file going, and what must it be
// to be accepted there." One row per destination the export pack produces a
// file for; the same registry pattern as styleSpec.ts and platformSpec.ts.
//
// platformSpec.ts answers a different question — how a script should PACE —
// and links each of its rows to one of these. Export validation, the
// publisher and the spend cap read the delivery facts from here.
//
// Upload limits are the platforms' published numbers as recorded on the date
// in the rules data file (see `policyRef`). They change; the owner verifies
// them there, not here.

import { destinationForPlatform } from "./platformSpec";

export type Destination = "youtube_long" | "youtube_shorts" | "tiktok" | "reels" | "linkedin" | "x";

/** How the publisher writes metadata. LinkedIn takes YouTube's long, sourced description. */
export type MetadataStyle = "youtube" | "instagram" | "x";

export interface DestinationSpec {
  id: Destination;
  label: string;
  aspect: "16:9" | "9:16";
  canvas: { width: number; height: number };
  /** Accepted length in seconds, inclusive. Short-form stops at the product's 90 s. */
  lengthBand: [number, number];
  maxFileBytes: number;
  fps: number;
  videoCodec: "h264";
  audioCodec: "aac";
  container: "mp4";
  /** Integrated loudness target (LUFS) and how far a file may sit from it. */
  loudness: { targetLufs: number; toleranceLu: number };
  /**
   * Fraction of the canvas each edge loses to the app's own UI. Captions and
   * on-screen text stay inside what is left.
   */
  captionSafeZone: { top: number; bottom: number; left: number; right: number };
  /** Per-draft spend cap for a draft made for this destination. */
  maxSpendUsd: number;
  metadataStyle: MetadataStyle;
  /** Key of this destination's entry in the dated rules data file. */
  policyRef: string;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

const SHORT_FORM = {
  aspect: "9:16" as const,
  canvas: { width: 1080, height: 1920 },
  fps: 30,
  videoCodec: "h264" as const,
  audioCodec: "aac" as const,
  container: "mp4" as const,
  loudness: { targetLufs: -14, toleranceLu: 2 },
  maxSpendUsd: 1.5,
};

export const DESTINATIONS: Record<Destination, DestinationSpec> = {
  youtube_long: {
    id: "youtube_long",
    label: "YouTube (long-form)",
    aspect: "16:9",
    canvas: { width: 1920, height: 1080 },
    lengthBand: [60, 3600],
    maxFileBytes: 256 * GB,
    fps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    container: "mp4",
    loudness: { targetLufs: -14, toleranceLu: 2 },
    captionSafeZone: { top: 0.05, bottom: 0.1, left: 0.05, right: 0.05 },
    // A 10-minute explainer costs several shorts' worth of narration and stills.
    maxSpendUsd: 4,
    metadataStyle: "youtube",
    policyRef: "youtube",
  },
  youtube_shorts: {
    ...SHORT_FORM,
    id: "youtube_shorts",
    label: "YouTube Shorts",
    lengthBand: [5, 90],
    maxFileBytes: 256 * GB,
    captionSafeZone: { top: 0.08, bottom: 0.2, left: 0.05, right: 0.12 },
    metadataStyle: "youtube",
    policyRef: "youtube",
  },
  tiktok: {
    ...SHORT_FORM,
    id: "tiktok",
    label: "TikTok",
    lengthBand: [5, 90],
    maxFileBytes: 287 * MB,
    captionSafeZone: { top: 0.08, bottom: 0.2, left: 0.05, right: 0.15 },
    metadataStyle: "instagram",
    policyRef: "tiktok",
  },
  reels: {
    ...SHORT_FORM,
    id: "reels",
    label: "Instagram / Facebook Reels",
    lengthBand: [5, 90],
    maxFileBytes: 4 * GB,
    captionSafeZone: { top: 0.14, bottom: 0.3, left: 0.05, right: 0.12 },
    metadataStyle: "instagram",
    policyRef: "meta",
  },
  linkedin: {
    ...SHORT_FORM,
    id: "linkedin",
    label: "LinkedIn",
    lengthBand: [5, 600],
    maxFileBytes: 5 * GB,
    captionSafeZone: { top: 0.05, bottom: 0.12, left: 0.05, right: 0.05 },
    maxSpendUsd: 2.5,
    metadataStyle: "youtube",
    policyRef: "linkedin",
  },
  x: {
    ...SHORT_FORM,
    id: "x",
    label: "X",
    lengthBand: [5, 140],
    maxFileBytes: 512 * MB,
    captionSafeZone: { top: 0.05, bottom: 0.12, left: 0.05, right: 0.05 },
    metadataStyle: "x",
    policyRef: "x",
  },
};

export const DESTINATION_IDS = Object.keys(DESTINATIONS) as Destination[];

export function isDestination(v: unknown): v is Destination {
  return DESTINATION_IDS.includes(v as Destination);
}

export function getDestination(id: Destination): DestinationSpec {
  return DESTINATIONS[id];
}

/** A draft's destination: the one chosen, else the one its pacing target implies. */
export function draftDestination(vc?: { destination?: unknown; platform?: unknown }): Destination | null {
  if (isDestination(vc?.destination)) return vc.destination;
  return vc?.platform ? destinationForPlatform(vc.platform) : null;
}
