// Whether a draft's script was written from a verified ResearchPack, and what
// it may cite. A draft is ungrounded when research failed verification and the
// script was generated from the raw source text instead; nothing checked its
// claims, so it must not be published as an accurate explainer.

import type { WebContext } from "../agents/researcher/schemas";

export interface GroundingState {
  grounded?: boolean;
  researchPack?: unknown;
}

// Drafts saved before `grounded` existed have no flag; the research pack is
// the only evidence that verification passed.
export function isGrounded(draft: GroundingState): boolean {
  return draft.grounded ?? !!draft.researchPack;
}

export function publishBlockReason(draft: GroundingState): string | null {
  return isGrounded(draft)
    ? null
    : "This draft was not written from verified research, so its claims were never checked against the source. Regenerate it with research before publishing.";
}

// Web citations go into a public description, so only real http(s) URLs pass.
export function collectSources(webContext: WebContext | null | undefined): string[] {
  const seen = new Set<string>();
  for (const raw of webContext?.citations ?? []) {
    const url = raw.trim();
    if (/^https?:\/\/\S+$/i.test(url)) seen.add(url);
  }
  return [...seen];
}
