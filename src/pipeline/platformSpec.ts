// Single source of truth for "how long should this video be, and how should
// it pace, given where it's going to be watched." Mirrors styleSpec.ts's
// registry pattern so script generation, the dashboard's platform selector,
// and any future render-side duration logic all read the same numbers
// instead of re-deriving them.

import { DESTINATIONS, isDestination, type Destination } from "./destinationSpec";

export type Platform = "general" | "tiktok_reels" | "youtube_shorts" | "linkedin" | "lesson_overview" | "lesson_explainer";

export interface PlatformSpec {
  id: Platform;
  label: string;
  // Target total length in seconds. For a row that names a destination this is
  // that destination's `length.target`, so pacing and export read one rule.
  targetDurationRange: [number, number];
  pacingNote: string;
  // Whether the final scene/beat must be a call to action. Lessons end on a
  // recap instead; "follow for more" is wrong in front of students.
  requiresCta: boolean;
  /**
   * Where a video paced this way is delivered, for the delivery facts (canvas,
   * limits, spend cap) in destinationSpec.ts. Null when the pacing names no
   * single destination.
   */
  destination: Destination | null;
}

export const PLATFORM_SPECS: Record<Platform, PlatformSpec> = {
  general: {
    id: "general",
    label: "General / unspecified",
    targetDurationRange: [30, 60],
    pacingNote: "No specific platform chosen — default to a balanced, broadly shareable pace.",
    requiresCta: true,
    destination: null,
  },
  tiktok_reels: {
    id: "tiktok_reels",
    label: "TikTok / Instagram Reels",
    targetDurationRange: DESTINATIONS.tiktok.length.target,
    pacingNote: "Extremely tight attention window — the hook must land in the first 1-2 seconds, cut anything that isn't essential, and keep every scene short.",
    requiresCta: true,
    destination: "tiktok",
  },
  youtube_shorts: {
    id: "youtube_shorts",
    label: "YouTube Shorts",
    targetDurationRange: DESTINATIONS.youtube_shorts.length.target,
    pacingNote: "Slightly more room than TikTok/Reels to build a complete thought, but still vertical-short pacing — no slow build-ups.",
    requiresCta: true,
    destination: "youtube_shorts",
  },
  linkedin: {
    id: "linkedin",
    label: "LinkedIn",
    targetDurationRange: DESTINATIONS.linkedin.length.target,
    pacingNote: "A more patient, professional audience — you can spend a few extra seconds establishing credibility/context before the payoff, and the CTA should read as professional (e.g. \"follow for more insights\"), not hypey.",
    requiresCta: true,
    destination: "linkedin",
  },
  // A chapter's overview video in a course. Short enough to generate in about
  // two minutes; "general" (30-60s) consistently produced ~50s videos.
  lesson_overview: {
    id: "lesson_overview",
    label: "Course lesson overview",
    targetDurationRange: [30, 40],
    pacingNote: "Students watching a chapter overview — a clear, calm teaching pace. Cover only the chapter's core idea, define each term once, no hype and no social-media calls to action.",
    requiresCta: false,
    destination: null,
  },
  // A full YouTube explainer on one topic. Styles cap scenes at 12-24, so at
  // 5-10 minutes each scene carries 15-30 seconds of narration.
  lesson_explainer: {
    id: "lesson_explainer",
    label: "Long-form explainer (YouTube)",
    targetDurationRange: DESTINATIONS.youtube_long.length.target,
    pacingNote: "A viewer who chose to learn this topic — a patient teaching pace (about 150 words a minute, so 750-1500 words in total). Build the idea step by step, define each term once, give a concrete example for each key point, and use longer scenes (15-30 seconds of narration each) rather than more of them. End on a short recap of the key ideas, not a social-media call to action.",
    requiresCta: false,
    destination: "youtube_long",
  },
};

const VALID_PLATFORMS = Object.keys(PLATFORM_SPECS) as Platform[];

// Unknown/legacy/missing platform → "general", same fallback pattern as
// resolveStyleType() in styleSpec.ts.
export function resolvePlatform(v: unknown): Platform {
  return VALID_PLATFORMS.includes(v as Platform) ? (v as Platform) : "general";
}

export function getPlatformSpec(v?: unknown): PlatformSpec {
  return PLATFORM_SPECS[resolvePlatform(v)];
}

/** The delivery destination a pacing target implies, if it names one. */
export function destinationForPlatform(v?: unknown): Destination | null {
  return getPlatformSpec(v).destination;
}

/** A draft's destination: the one chosen, else the one its pacing target implies. */
export function draftDestination(vc?: { destination?: unknown; platform?: unknown }): Destination | null {
  if (isDestination(vc?.destination)) return vc.destination;
  return vc?.platform ? destinationForPlatform(vc.platform) : null;
}
