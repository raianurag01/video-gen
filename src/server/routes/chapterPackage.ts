import { Router, Request, Response, NextFunction } from "express";
import fs from "fs";
import path from "path";
import { z } from "zod";
import { DraftsDB, getActiveVariant } from "../../pipeline/db";
import { assertPublishable } from "../../pipeline/grounding";
import { buildCaptionCues, toVtt, type CaptionCue } from "../../pipeline/chapterCaptions";
import { TranscriptSchema, type Transcript } from "../../pipeline/transcript";
import { transcribeMedia } from "../../services/transcribe";
import { callGemini } from "../../core/geminiRetry";
import { logger } from "../../core/logger";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/jobs/chapter-package { draftId }
//
// Everything an overview-video editor needs once a chapter video has rendered:
// smart captions timed to the audio actually in the video, plus a title,
// learning objectives and keywords, ready to publish an educational video.
//
// The transcript and the metadata are cached next to the video and rebuilt only
// when the video file changes, so reopening a chapter costs nothing.
// ─────────────────────────────────────────────────────────────────────────────

interface RouteDependencies {
  draftsDb: DraftsDB;
  outputBase: string;
}

const MetadataSchema = z.object({
  title: z.string(),
  learningObjectives: z.array(z.string()),
  keywords: z.array(z.string()),
});
type ChapterMetadata = z.infer<typeof MetadataSchema>;

interface Cached<T> {
  videoMtimeMs: number;
  value: T;
}

function readCache<T>(file: string, videoMtimeMs: number): T | null {
  try {
    const cached = JSON.parse(fs.readFileSync(file, "utf8")) as Cached<T>;
    return cached.videoMtimeMs === videoMtimeMs ? cached.value : null;
  } catch {
    return null;
  }
}

function writeCache<T>(file: string, videoMtimeMs: number, value: T): void {
  fs.writeFileSync(file, JSON.stringify({ videoMtimeMs, value } satisfies Cached<T>));
}

const clean = (items: string[], max: number): string[] => {
  const seen = new Set<string>();
  return items
    .map((s) => s.trim().replace(/\s+/g, " "))
    .filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()))
    .slice(0, max);
};

export function createChapterPackageRoutes(deps: RouteDependencies): Router {
  const router = Router();

  router.post("/jobs/chapter-package", validate(Bodies.draftOnly), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId } = req.body as { draftId?: string };
      if (!draftId) {
        res.status(400).json({ error: "draftId is required" });
        return;
      }
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      assertPublishable(draft);
      const outputDir = path.resolve(deps.outputBase, draftId);
      const videoFile = path.join(outputDir, "final_render.mp4");
      if (draft.renderStatus !== "done" || !fs.existsSync(videoFile)) {
        res.status(409).json({ error: "This chapter's video has not finished rendering yet." });
        return;
      }
      const variant = getActiveVariant(draft);
      if (!variant) {
        res.status(409).json({ error: "draft has no script variant" });
        return;
      }
      const videoMtimeMs = fs.statSync(videoFile).mtimeMs;
      const sceneTexts = variant.scenes.map((s) => s.audio.text ?? "").filter((t) => t.trim());

      // 1. Smart captions, timed to the finished video's own audio.
      const transcriptCache = path.join(outputDir, "chapter_transcript.json");
      let transcript = readCache<Transcript>(transcriptCache, videoMtimeMs);
      if (!transcript) {
        const options = { workDir: outputDir, draftId, diarize: false };
        let raw: Transcript;
        try {
          raw = await transcribeMedia(videoFile, options);
        } catch (err) {
          // xAI is the cheap default but refuses outright once its credits or
          // spending limit run out; captions should not depend on that account.
          if (/BUDGET_CAP_EXCEEDED/.test((err as Error).message)) throw err;
          logger.warn({ draftId, err: (err as Error).message }, "Default transcription failed — retrying with ElevenLabs");
          raw = await transcribeMedia(videoFile, { ...options, provider: "elevenlabs" });
        }
        transcript = TranscriptSchema.parse(raw);
        writeCache(transcriptCache, videoMtimeMs, transcript);
      }
      const captions: CaptionCue[] = buildCaptionCues(sceneTexts, transcript.words);
      fs.writeFileSync(path.join(outputDir, "captions.vtt"), toVtt(captions), "utf8");

      // 2. Title, learning objectives and keywords.
      const metadataCache = path.join(outputDir, "chapter_metadata.json");
      let metadata = readCache<ChapterMetadata>(metadataCache, videoMtimeMs);
      if (!metadata) {
        const pack = draft.researchPack;
        const narration = sceneTexts.join(" ");
        const generated = await callGemini<ChapterMetadata>(
          {
            systemInstruction: [
              "You write catalogue metadata for a short educational overview video in a college course.",
              "Return:",
              "- title: the chapter's concept as a clear course-style title, 3-8 words, Title Case, no clickbait, no emoji, no trailing punctuation.",
              "- learningObjectives: 3-5 objectives, each one sentence starting with a measurable action verb (Explain, Identify, Apply, Distinguish, Record...), covering only what the video actually teaches.",
              "- keywords: 5-10 short subject terms a student would search for, most important first, no hashtags, no duplicates.",
            ].join("\n"),
            contents: JSON.stringify({
              workingTopic: pack?.topic ?? draft.topic,
              summary: pack?.oneLiner,
              audience: pack?.audience,
              termsDefined: pack?.termsToDefine,
              narration,
            }),
            draftId,
            agentName: "publisher",
            action: "chapter_metadata",
          },
          MetadataSchema
        );
        metadata = {
          title: generated.title.trim().replace(/[.!?]+$/, "") || draft.topic,
          learningObjectives: clean(generated.learningObjectives, 5),
          keywords: clean(generated.keywords, 10),
        };
        writeCache(metadataCache, videoMtimeMs, metadata);
      }

      logger.info({ draftId, cues: captions.length, keywords: metadata.keywords.length }, "Chapter package ready");
      res.json({
        draftId,
        title: metadata.title,
        learningObjectives: metadata.learningObjectives,
        keywords: metadata.keywords,
        captions,
        size: draft.renderConfig?.size ?? "9:16",
        videoPath: `/output/${draftId}/final_render.mp4`,
        captionsPath: `/output/${draftId}/captions.vtt`,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
