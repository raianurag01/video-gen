// Re-checks narration against the draft's verified research pack. An edited
// script (revise-script, a chat patch) is ungrounded until this passes: the
// claims it was written from were verified, but nothing has verified that the
// new wording still says only what those claims support.

import { z } from "zod";
import { callGemini } from "../core/geminiRetry";
import type { ResearchPack } from "../agents/researcher/schemas";
import type { Script } from "../agents/scriptWriter";

const CheckSchema = z.object({
  unsupported: z.array(z.object({
    variantId: z.string(),
    sceneId: z.string(),
    sentence: z.string(),
    why: z.string(),
  })),
});

export type UnsupportedSentence = z.infer<typeof CheckSchema>["unsupported"][number];

export interface GroundingCheck {
  ok: boolean;
  unsupported: UnsupportedSentence[];
}

const SYSTEM = `You are a fact checker for an educational explainer video.
The ONLY evidence you may use is the list of VERIFIED CLAIMS. General knowledge does not count.
For every narration sentence, decide whether each factual statement in it is supported by a verified claim.
Report a sentence as unsupported when it states a fact, number, date, cause or comparison that no verified claim supports,
when it overstates a claim (e.g. "always" for "often"), or when it says something on the DO NOT CLAIM list.
Hooks, questions, transitions, definitions of terms, opinions clearly framed as opinions and calls to action are fine.
Return JSON: {"unsupported":[{"variantId":"...","sceneId":"...","sentence":"...","why":"..."}]}. An empty list means every sentence is supported.`;

export async function checkScriptsAgainstPack(
  pack: ResearchPack,
  scripts: Record<string, Script>,
  draftId?: string
): Promise<GroundingCheck> {
  const claims = pack.claims
    .map((c) => `- [${c.claimId}] (${c.support}) ${c.text}${c.sourceExcerpt ? ` — source: "${c.sourceExcerpt}"` : ""}`)
    .join("\n");
  const narration = Object.entries(scripts)
    .flatMap(([variantId, script]) => script.scenes.map((s) =>
      `variantId=${variantId} sceneId=${String(s.sceneId)}: ${s.audio.text ?? ""}`))
    .join("\n");
  const contents = `VERIFIED CLAIMS:\n${claims || "(none)"}\n\nDO NOT CLAIM:\n${
    (pack.doNotClaim ?? []).map((d) => `- ${d}`).join("\n") || "(none)"}\n\nNARRATION:\n${narration}`;

  const result = await callGemini(
    { systemInstruction: SYSTEM, contents, draftId, agentName: "researcher", action: "grounding_recheck" },
    CheckSchema
  );
  return { ok: result.unsupported.length === 0, unsupported: result.unsupported };
}
