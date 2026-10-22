import { z } from "zod";
import { callGemini } from "../core/geminiRetry";
import { zodToGemini } from "../core/zodToGemini";
import { logger } from "../core/logger";
import { getPlatformSpec, type Platform } from "../pipeline/platformSpec";
import { getRelevantLessons, formatLessonsBlock } from "../pipeline/agentMemory";
import {
  MomentCandidateSchema,
  refineMoments,
  windowCandidates,
  type Moment,
} from "../pipeline/moments";
import { speakerTurns, type Transcript } from "../pipeline/transcript";

const MomentListSchema = z.object({
  moments: z.array(MomentCandidateSchema),
});
const MOMENT_LIST_GEMINI = zodToGemini(MomentListSchema);

/**
 * Renders the transcript as timestamped lines. The model needs to see real
 * timecodes next to real words, because its entire job is to hand back a pair
 * of numbers that point at a specific passage.
 */
function formatTranscriptForModel(transcript: Transcript, maxChars = 40_000): string {
  const turns = speakerTurns(transcript);
  const lines: string[] = [];

  if (turns.length > 1) {
    for (const turn of turns) {
      lines.push(`[${turn.start.toFixed(1)}–${turn.end.toFixed(1)}] ${turn.speaker}: ${turn.text}`);
    }
  } else {
    // Undiarized: chunk into ~10s lines so timecodes stay dense enough to aim with.
    let buf: string[] = [];
    let start = transcript.words[0]?.start ?? 0;
    for (const w of transcript.words) {
      buf.push(w.text);
      if (w.end - start >= 10) {
        lines.push(`[${start.toFixed(1)}–${w.end.toFixed(1)}] ${buf.join(" ")}`);
        buf = [];
        start = w.end;
      }
    }
    if (buf.length) lines.push(`[${start.toFixed(1)}–${(transcript.durationSeconds).toFixed(1)}] ${buf.join(" ")}`);
  }

  const text = lines.join("\n");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n[transcript truncated]" : text;
}

export interface ExtractOptions {
  platform?: Platform;
  maxResults?: number;
  draftId?: string;
  /**
   * What the clips are for, in the user's words ("every time she explains the
   * pricing change"). Replaces the generic "compelling short video" brief, and
   * a passage off it is not a moment however good it is.
   */
  prompt?: string;
}

const MAX_PROMPT_CHARS = 1000;

/** The selection brief: the user's prompt when there is one, else the generic one. */
export function selectionBrief(prompt?: string): string {
  const brief = prompt
    ?.slice(0, MAX_PROMPT_CHARS)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
  if (!brief) return "Find the passages that would each stand alone as a compelling short video.";
  return `The clips are for this brief, in the requester's words:
"""
${brief}
"""
Find the passages that answer that brief and would each stand alone as a short video. A passage
that does not fit the brief is not a moment, however compelling it is: leave it out.`;
}

export class MomentExtractorAgent {
  /**
   * Finds the passages worth clipping. The model supplies judgement only; every
   * timecode it returns is then snapped, clamped, duration-checked and
   * de-overlapped by refineMoments — so a hallucinated or sloppy number cannot
   * produce a clip that starts mid-word or runs the wrong length.
   *
   * Falls back to mechanical windowing if the model call fails, so a transient
   * API problem degrades the quality of the result rather than losing it.
   */
  async extract(transcript: Transcript, opts: ExtractOptions = {}): Promise<Moment[]> {
    const platform = opts.platform ?? "general";
    const spec = getPlatformSpec(platform);
    const [minDur, maxDur] = spec.targetDurationRange;

    if (transcript.words.length === 0) return [];

    const lessons = formatLessonsBlock(
      getRelevantLessons({ platform, agent: "momentExtractor" }, 5)
    );

    let candidates;
    try {
      const result = await callGemini(
        {
          contents: `You are a short-form video editor reviewing a transcript of a longer recording.
${selectionBrief(opts.prompt)}

A clippable moment:
- Opens on a hook — a claim, a question, a number, a contradiction. Never on setup or throat-clearing.
- Is self-contained: it makes sense to someone who has not seen the rest of the recording.
- Resolves. It pays off the thing it opened with rather than trailing off mid-thought.
- Is ONE idea. Two half-ideas stitched together is not a moment.

Do NOT return: pleasantries, introductions, logistics, tangents, or a passage whose meaning
depends on something said minutes earlier.

Target duration for ${spec.id}: ${minDur}-${maxDur} seconds. ${spec.pacingNote ?? ""}

For each moment give:
- startSeconds / endSeconds: read them off the timecodes in the transcript below. Start ON the
  hook's first word, not a few seconds before it.
- title: how you would name this clip in a content calendar.
- reason: one sentence on why this holds attention.
- score: 0-1, your honest confidence it will retain a scrolling viewer.

Return the ${opts.maxResults ?? 5} strongest. Fewer is fine — returning weak moments to hit a
count is worse than returning two good ones.
${lessons}

TRANSCRIPT (timecodes in seconds):
${formatTranscriptForModel(transcript)}`,
          responseSchema: MOMENT_LIST_GEMINI,
          draftId: opts.draftId,
          agentName: "system",
          action: "extract_moments",
          timeoutMs: 60_000,
        },
        MomentListSchema
      );
      candidates = result.moments;
      logger.info({ count: candidates.length, platform }, "Moment extraction returned candidates");
    } catch (err) {
      logger.warn(
        { error: (err as Error).message },
        "Moment extraction model call failed — falling back to mechanical windowing"
      );
      candidates = windowCandidates(transcript, { platform });
    }

    return refineMoments(transcript, candidates, {
      platform,
      maxResults: opts.maxResults ?? 5,
    });
  }
}
