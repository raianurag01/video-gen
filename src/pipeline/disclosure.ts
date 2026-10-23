// The AI / synthetic-content decision a draft needs before it may be exported
// for a destination. Every file this tool makes has a synthetic voice or
// generated visuals in it, so the question is never skipped. It is answered
// once per destination and recorded, and DISCLOSURE.md tells the uploader how
// to carry the answer out.

import { DESTINATIONS, type Destination } from "./destinationSpec";
import { DISCLOSURE_RULES, ruleProvenanceLine } from "./disclosureRules";

export interface DisclosureDecision {
  /**
   * "label": the upload will carry the platform's AI / synthetic-content label.
   * "none": the owner judged no label is required here, for `reason`.
   */
  aiLabel: "label" | "none";
  reason?: string;
  decidedAt: string;
}

export type DisclosureDecisions = Partial<Record<Destination, DisclosureDecision>>;

export interface DisclosureState {
  disclosures?: DisclosureDecisions;
}

/** Why the draft may not be exported for `destination`, or null when it may. */
export function disclosureBlockReason(draft: DisclosureState, destination: Destination): string | null {
  if (draft.disclosures?.[destination]) return null;
  return `No AI-content disclosure decision is recorded for ${DESTINATIONS[destination].label}. Record one before exporting for it.`;
}

/** Refusal from assertPublishable. `statusCode` makes the error handler answer 409. */
export class DisclosureRequiredError extends Error {
  readonly statusCode = 409;
  constructor(reason: string) {
    super(reason);
    this.name = "DisclosureRequiredError";
  }
}

/**
 * DISCLOSURE.md for an export pack: per destination, the decision recorded,
 * the label step that carries it out, the music and credit rules, and when
 * each rule was last checked.
 */
export function renderDisclosureChecklist(
  topic: string,
  decisions: DisclosureDecisions,
  destinations: Destination[],
  now: Date = new Date()
): string {
  const out = [
    `# Disclosure and credits checklist`,
    ``,
    `Video: ${topic}`,
    `Written: ${now.toISOString().slice(0, 10)}`,
    ``,
    `This video has AI-generated narration or visuals. Nothing here is uploaded for you. Tick each item as you upload.`,
  ];
  for (const id of destinations) {
    const dest = DESTINATIONS[id];
    const rule = DISCLOSURE_RULES[dest.policyRef];
    const decision = decisions[id];
    out.push(``, `## ${dest.label}`, ``);
    out.push(decision
      ? `Decision (${decision.decidedAt.slice(0, 10)}): ${decision.aiLabel === "label"
        ? "apply the AI / synthetic-content label."
        : `no label${decision.reason ? `, because ${decision.reason}` : ""}.`}`
      : `Decision: NONE RECORDED. Do not upload until one is.`);
    if (!rule) {
      out.push(``, `- [ ] No rule is on file for this destination. Check its current policy yourself.`);
      continue;
    }
    out.push(
      ``,
      `- [ ] Label: ${rule.labelStep}`,
      `- [ ] Music: ${rule.musicRule}`,
      `- [ ] Credits: ${rule.creditRule}`,
      ``,
      ruleProvenanceLine(rule),
    );
  }
  return out.join("\n") + "\n";
}
