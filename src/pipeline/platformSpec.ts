// Single source of truth for "how long should this video be, and how should
// it pace, given where it's going to be watched." Mirrors styleSpec.ts's
// registry pattern so script generation, the dashboard's platform selector,
// and any future render-side duration logic all read the same numbers
// instead of re-deriving them.

export type Platform = "general" | "tiktok_reels" | "youtube_shorts" | "linkedin" | "lesson_overview";

export interface PlatformSpec {
  id: Platform;
  label: string;
  // Optimal total video length range in seconds, per the platform's own
  // documented engagement/completion-rate research.
  targetDurationRange: [number, number];
  pacingNote: string;
}

export const PLATFORM_SPECS: Record<Platform, PlatformSpec> = {
  general: {
    id: "general",
    label: "General / unspecified",
    targetDurationRange: [30, 60],
    pacingNote: "No specific platform chosen — default to a balanced, broadly shareable pace.",
  },
  tiktok_reels: {
    id: "tiktok_reels",
    label: "TikTok / Instagram Reels",
    targetDurationRange: [7, 20],
    pacingNote: "Extremely tight attention window — the hook must land in the first 1-2 seconds, cut anything that isn't essential, and keep every scene short.",
  },
  youtube_shorts: {
    id: "youtube_shorts",
    label: "YouTube Shorts",
    targetDurationRange: [15, 30],
    pacingNote: "Slightly more room than TikTok/Reels to build a complete thought, but still vertical-short pacing — no slow build-ups.",
  },
  linkedin: {
    id: "linkedin",
    label: "LinkedIn",
    targetDurationRange: [30, 90],
    pacingNote: "A more patient, professional audience — you can spend a few extra seconds establishing credibility/context before the payoff, and the CTA should read as professional (e.g. \"follow for more insights\"), not hypey.",
  },
  // A chapter's overview video in a course. Short enough to generate in about
  // two minutes; "general" (30-60s) consistently produced ~50s videos.
  lesson_overview: {
    id: "lesson_overview",
    label: "Course lesson overview",
    targetDurationRange: [30, 40],
    pacingNote: "Students watching a chapter overview — a clear, calm teaching pace. Cover only the chapter's core idea, define each term once, no hype and no social-media calls to action.",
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
