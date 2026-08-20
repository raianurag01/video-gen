import { z } from "zod";
import { callGemini } from "../core/geminiRetry";
import { zodToGemini } from "../core/zodToGemini";
import { logger } from "../core/logger";
import { speakerTurns, type Transcript } from "../pipeline/transcript";
import {
  detectFiller,
  summarizeFiller,
  type TimeRange,
  type FillerOptions,
} from "../pipeline/editPasses";

// ─────────────────────────────────────────────────────────────────────────────
// The paper-cut pass.
//
// Documentary editors transcribe first and build the structure on paper before
// touching a timeline. This is that pass: it works entirely in text, and its
// output is a list of ranges to remove.
//
// Two layers, kept separate on purpose:
//   - Mechanical (pure, in editPasses.ts): filler words, dead air. No judgement
//     required, no model call, no cost.
//   - Editorial (here): passages that do not earn their place. Judgement only a
//     model can supply, and the expensive half — so it is opt-in.
// ─────────────────────────────────────────────────────────────────────────────

const CutListSchema = z.object({
  cuts: z.array(z.object({
    startSeconds: z.number(),
    endSeconds: z.number(),
    reason: z.string(),
    /** How sure the model is this is safe to lose. */
    confidence: z.number().min(0).max(1).default(0.5),
  })),
});
const CUT_LIST_GEMINI = zodToGemini(CutListSchema);

export interface PaperCutOptions extends FillerOptions {
  /** Run the model pass for editorial cuts, not just mechanical cleanup. */
  editorial?: boolean;
  /** Discard model cuts below this confidence. */
  minConfidence?: number;
  /** Refuse to remove more than this fraction of the runtime. */
  maxRemovalRatio?: number;
  draftId?: string;
}

export interface PaperCutResult {
  ranges: TimeRange[];
  removedSeconds: number;
  fillerWordCount: number;
  pauseCount: number;
  editorialCuts: number;
  /** Cuts that were proposed and then rejected, with the reason. */
  rejected: Array<{ start: number; end: number; reason: string }>;
}

function formatForModel(transcript: Transcript, maxChars = 40_000): string {
  const turns = speakerTurns(transcript);
  const lines = turns.length > 1
    ? turns.map((t) => `[${t.start.toFixed(1)}–${t.end.toFixed(1)}] ${t.speaker}: ${t.text}`)
    : transcript.words.reduce<string[]>((acc, w, i) => {
        if (i % 25 === 0) acc.push(`[${w.start.toFixed(1)}] `);
        acc[acc.length - 1] += `${w.text} `;
        return acc;
      }, []);
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated]` : text;
}

export class PaperCutAgent {
  /**
   * Produces the cut list. Mechanical cleanup always runs; the editorial pass
   * only when asked.
   *
   * Every model-proposed cut is then checked against guards it cannot override:
   * a confidence floor, and a cap on total runtime removed. An agent that
   * decides two thirds of the recording is filler is wrong, and the cheapest
   * place to catch that is before anything is applied.
   */
  async plan(transcript: Transcript, opts: PaperCutOptions = {}): Promise<PaperCutResult> {
    const mechanical = detectFiller(transcript, opts);
    const summary = summarizeFiller(mechanical);
    const rejected: PaperCutResult["rejected"] = [];

    if (!opts.editorial || transcript.words.length === 0) {
      return { ...summary, editorialCuts: 0, rejected };
    }

    const total = transcript.durationSeconds || (transcript.words.at(-1)?.end ?? 0);
    const minConfidence = opts.minConfidence ?? 0.6;
    const maxRatio = opts.maxRemovalRatio ?? 0.4;

    let editorial: TimeRange[] = [];
    try {
      const result = await callGemini(
        {
          contents: `You are doing a paper cut on an interview transcript — deciding what does not
earn its place before anyone touches a timeline.

Mark for removal:
- Repetition: the same point made twice, where the weaker telling can go.
- False starts and restarts, where the speaker abandons a sentence and begins again.
- Tangents that do not serve the through-line.
- Logistics, throat-clearing, and pleasantries.

Do NOT mark for removal:
- Anything carrying a fact, number, name or claim.
- The setup a later payoff depends on.
- Personality. A tightened edit still has to sound like a person talking.

For each cut give startSeconds, endSeconds, a one-line reason, and confidence 0-1.
Cut on sentence boundaries; never mid-sentence. When unsure, leave it in — a viewer
notices a botched cut far more than a slightly long one.

TRANSCRIPT:
${formatForModel(transcript)}`,
          responseSchema: CUT_LIST_GEMINI,
          draftId: opts.draftId,
          agentName: "system",
          action: "paper_cut",
          timeoutMs: 60_000,
        },
        CutListSchema
      );

      // Guard rail 1: confidence floor and basic sanity.
      const passed = [];
      for (const c of result.cuts) {
        if (c.confidence < minConfidence) {
          rejected.push({ start: c.startSeconds, end: c.endSeconds, reason: `confidence ${c.confidence} below ${minConfidence}` });
          continue;
        }
        if (c.endSeconds <= c.startSeconds || c.startSeconds < 0 || c.endSeconds > total + 1) {
          rejected.push({ start: c.startSeconds, end: c.endSeconds, reason: "range is invalid or outside the media" });
          continue;
        }
        passed.push(c);
      }

      // Guard rail 2: a cap on how much can go. Applied highest-confidence
      // first, so hitting the cap drops the model's own weakest suggestions.
      const budget = total * maxRatio - summary.removedSeconds;
      let spent = 0;
      for (const c of passed.sort((a, b) => b.confidence - a.confidence)) {
        const len = c.endSeconds - c.startSeconds;
        if (spent + len > budget) {
          rejected.push({ start: c.startSeconds, end: c.endSeconds, reason: `would exceed the ${(maxRatio * 100).toFixed(0)}% removal cap` });
          continue;
        }
        spent += len;
        editorial.push({ start: c.startSeconds, end: c.endSeconds, label: `editorial: ${c.reason}` });
      }
    } catch (err) {
      logger.warn(
        { error: (err as Error).message },
        "Paper-cut editorial pass failed — returning mechanical cleanup only"
      );
      editorial = [];
    }

    const all = [...mechanical, ...editorial].sort((a, b) => a.start - b.start);
    const merged = summarizeFiller(all);

    logger.info(
      { mechanical: mechanical.length, editorial: editorial.length, rejected: rejected.length, removedSeconds: merged.removedSeconds },
      "Paper cut planned"
    );

    return {
      ...merged,
      fillerWordCount: summary.fillerWordCount,
      pauseCount: summary.pauseCount,
      editorialCuts: editorial.length,
      rejected,
    };
  }
}
