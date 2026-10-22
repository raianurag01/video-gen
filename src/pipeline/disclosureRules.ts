// What each platform asks of an upload that contains AI-generated or synthetic
// content, as data. DISCLOSURE.md in every export pack is written from this.
//
// These rules change without notice. Each entry records when it was drafted and
// when the owner last checked it against its source; `checkedOn: null` means
// nobody has, and the checklist says so rather than presenting it as current.
// To verify one: read `sourceUrl`, correct the text, set `checkedOn` to that day.
//
// Keyed by DestinationSpec.policyRef — YouTube long-form and Shorts share one.

export interface DisclosureRule {
  platform: string;
  /** Where the uploader records the AI / synthetic-content label. */
  labelStep: string;
  /** What the platform asks of music in the upload. */
  musicRule: string;
  /** What credits the upload has to carry. */
  creditRule: string;
  sourceUrl: string;
  /** ISO date the text was written. */
  draftedOn: string;
  /** ISO date the owner confirmed it against `sourceUrl`, or null if not yet. */
  checkedOn: string | null;
}

export const DISCLOSURE_RULES: Record<string, DisclosureRule> = {
  youtube: {
    platform: "YouTube (long-form and Shorts)",
    labelStep:
      "In YouTube Studio's upload Details, answer the \"Altered content\" question. Answer yes when the video shows realistic synthetic content: a synthetic voice that sounds like a real person, or realistic generated people or places.",
    musicRule:
      "Music must be licensed for commercial use. A Content ID claim on generated music is resolved by proving the licence, so keep the provider plan's terms on file.",
    creditRule: "Put the sources and asset credits from CREDITS.txt in the description.",
    sourceUrl: "https://support.google.com/youtube/answer/14328491",
    draftedOn: "2026-10-22",
    checkedOn: null,
  },
  tiktok: {
    platform: "TikTok",
    labelStep:
      "When posting, open More options and turn on \"AI-generated content\". It is required for realistic AI-generated images, video or audio.",
    musicRule:
      "Business accounts may only use commercially licensed music. Generated music needs a plan that grants commercial use.",
    creditRule: "Put the credits in the caption, or on a pinned comment if the caption has no room.",
    sourceUrl: "https://support.tiktok.com/en/using-tiktok/creating-videos/ai-generated-content",
    draftedOn: "2026-10-22",
    checkedOn: null,
  },
  meta: {
    platform: "Instagram / Facebook Reels",
    labelStep:
      "Before sharing, open Advanced settings and turn on \"Add AI label\". It is required for photorealistic video or realistic-sounding audio that was digitally created or altered.",
    musicRule:
      "Audio from outside Meta's library must be licensed for the account's use. Business accounts may only use commercially licensed music.",
    creditRule: "Put the credits in the caption.",
    sourceUrl: "https://www.facebook.com/help/1575021356386594",
    draftedOn: "2026-10-22",
    checkedOn: null,
  },
  linkedin: {
    platform: "LinkedIn",
    labelStep:
      "LinkedIn has no upload toggle. It shows Content Credentials when the file carries them. State in the post text that the video uses AI-generated narration or visuals.",
    musicRule: "Music must be licensed for commercial use.",
    creditRule: "Put the sources and credits in the post text or in the first comment.",
    sourceUrl: "https://www.linkedin.com/help/linkedin/answer/a6282984",
    draftedOn: "2026-10-22",
    checkedOn: null,
  },
  x: {
    platform: "X",
    labelStep:
      "X has no upload toggle. Under its synthetic and manipulated media policy, state in the post that the video is AI-generated, so it cannot be read as real footage.",
    musicRule: "Music must be licensed for commercial use. Unlicensed audio can be removed after a copyright notice.",
    creditRule: "Put the credits in the post or in a reply under it.",
    sourceUrl: "https://help.x.com/en/rules-and-policies/manipulated-media",
    draftedOn: "2026-10-22",
    checkedOn: null,
  },
};

/** The line the checklist prints under each rule. */
export function ruleProvenanceLine(rule: DisclosureRule): string {
  return rule.checkedOn
    ? `Rule checked on ${rule.checkedOn}, source ${rule.sourceUrl}`
    : `Rule NOT yet checked (drafted ${rule.draftedOn}); verify against the source before uploading: ${rule.sourceUrl}`;
}
