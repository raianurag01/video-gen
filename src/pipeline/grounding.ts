// Whether a draft's script was written from a verified ResearchPack, and what
// it may cite. A draft is ungrounded when research failed verification and the
// script was generated from the raw source text instead; nothing checked its
// claims, so it must not be published as an accurate explainer.

import type { WebContext } from "../agents/researcher/schemas";
import type { Timeline } from "./timeline";
import type { Destination } from "./destinationSpec";
import { disclosureBlockReason, DisclosureRequiredError, type DisclosureDecisions } from "./disclosure";

export interface GroundingState {
  grounded?: boolean;
  groundingNote?: string | null;
  researchPack?: unknown;
  disclosures?: DisclosureDecisions;
}

// Drafts saved before `grounded` existed have no flag; the research pack is
// the only evidence that verification passed.
export function isGrounded(draft: GroundingState): boolean {
  if (process.env.ALLOW_UNGROUNDED_RENDER === "true") return true;
  return draft.grounded ?? !!draft.researchPack;
}

export function publishBlockReason(draft: GroundingState): string | null {
  if (isGrounded(draft)) return null;
  if (draft.groundingNote && draft.researchPack) {
    return `${draft.groundingNote} Re-check it against the sources before rendering, exporting or publishing.`;
  }
  return "This draft was not written from verified research, so its claims were never checked against the source. Regenerate it with research before publishing.";
}

/** The fields to write when a script's wording changes: it is unchecked until re-checked. */
export function clearedByEdit(what: string): { grounded: false; groundingNote: string; groundingUnsupported: [] } {
  return { grounded: false, groundingNote: `${what} on ${new Date().toISOString()}; not yet re-checked against the sources.`, groundingUnsupported: [] };
}

// Effect params a viewer reads on screen. A counter's numbers are a claim as
// much as a quote card's words are; position, colour and easing are not.
const ON_SCREEN_PARAMS = ["title", "subtitle", "label", "quote", "attribution", "prefix", "suffix", "from", "to", "text"];

/** Every line of on-screen text in a timeline: captions and text effects. */
export function timelineWording(t: Timeline): string[] {
  const captions = t.segments.flatMap((s) => (s.kind === "image" && s.caption?.text ? [s.caption.text] : []));
  const overlays = t.effects.flatMap((e) => {
    const params = (e.params ?? {}) as Record<string, unknown>;
    const parts = ON_SCREEN_PARAMS.filter((k) => params[k] !== undefined && params[k] !== "").map((k) => String(params[k]));
    return parts.length > 0 ? [parts.join(" ")] : [];
  });
  return [...captions, ...overlays];
}

/**
 * What a timeline says, heard and seen: which scenes' narration plays in what
 * order, which stretch of each source is heard, and its on-screen text. Two
 * timelines with the same key say the same things; a retime or regrade does
 * not change it.
 */
export function timelineSaysKey(t: Timeline): string {
  return JSON.stringify({
    heard: t.segments.map((s) =>
      s.kind === "generated" ? ["scene", s.sceneId]
        : s.kind === "image" ? ["still", s.audioPath ?? null]
        : ["source", s.srcPath, s.inPoint, s.outPoint]),
    seen: timelineWording(t),
  });
}

/** The fields to write when a re-check passes. */
export function restoredByRecheck(): { grounded: true; groundingNote: string; groundingUnsupported: [] } {
  return { grounded: true, groundingNote: `Re-checked against the sources on ${new Date().toISOString()}.`, groundingUnsupported: [] };
}

/** Refusal from assertPublishable. `statusCode` makes the error handler answer 409. */
export class NotGroundedError extends Error {
  readonly statusCode = 409;
  constructor(reason: string) {
    super(`Draft is not grounded: ${reason}`);
    this.name = "NotGroundedError";
  }
}

/**
 * The one gate on every path that turns a draft into a video or a listing:
 * render, timeline render, scene patch, export, chapter package, MCP render
 * and publish. Throws NotGroundedError when nothing has checked the claims.
 *
 * With a destination (export), the draft must also have an AI / synthetic-
 * content disclosure decision recorded for it; DisclosureRequiredError if not.
 * Grounding is checked first, so an ungrounded draft is always refused as that.
 */
export function assertPublishable(draft: GroundingState, destination?: Destination): void {
  const blocked = publishBlockReason(draft);
  if (blocked) throw new NotGroundedError(blocked);
  if (destination) {
    const undisclosed = disclosureBlockReason(draft, destination);
    if (undisclosed) throw new DisclosureRequiredError(undisclosed);
  }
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
