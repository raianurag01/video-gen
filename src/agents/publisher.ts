import { z } from "zod";
import type { Script } from "./scriptWriter";
import { callGemini } from "../core/geminiRetry";
import { zodToGemini } from "../core/zodToGemini";
import { logger } from "../core/logger";
import type { MetadataStyle } from "../pipeline/destinationSpec";
import { getRelevantLessons, formatLessonsBlock } from "../pipeline/agentMemory";

export interface PublishMetadata {
  title: string;
  description: string;
  tags: string[];
  firstCommentHook: string;
  chapters?: { time: string; label: string }[];
  /** Web sources the script's research cited. Empty when there were none. */
  sources?: string[];
}

// The metadata styles are the destination registry's: each destination row
// names the one it is written in.
export type Platform = MetadataStyle;

// Only YouTube descriptions have room for a source list; the short-form
// platforms get the list in `sources` for the uploader to place.
export function attachSources(meta: PublishMetadata, sources: string[], platform: Platform): PublishMetadata {
  const description = platform === "youtube" && sources.length > 0
    ? `${meta.description}\n\nSources:\n${sources.map((s) => `- ${s}`).join("\n")}`
    : meta.description;
  return { ...meta, description, sources: [...sources] };
}

// ── Zod schemas for Gemini output ──
const ChapterSchema = z.object({
  time: z.string(),
  label: z.string(),
});

const PublishMetadataSchema = z.object({
  title: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  firstCommentHook: z.string(),
  chapters: z.array(ChapterSchema).optional(),
});

const PUBLISH_GEMINI = zodToGemini(PublishMetadataSchema);

// ── Platform-specific prompts ──
const PLATFORM_INSTRUCTIONS: Record<Platform, string> = {
  youtube: `Platform: YouTube
- Title: SEO-optimized, under 70 characters, include a power word and the year. Do NOT just split the topic into words.
- Description: 3-4 compelling sentences about the content, then a blank line, then "📌 CHAPTERS" followed by timestamped chapter markers derived from the actual scene timestamps. End with 2-3 relevant hashtags.
- Tags: 8-12 SEO keywords that a viewer would actually search for. Mix broad and specific terms. Never include stop words like "how", "is", "the" as standalone tags.
- First comment hook: An engaging pinned comment that drives replies (ask a question, create curiosity, or call for opinions).
- Chapters: Generate from actual scene timestamps. Format each as "M:SS Label".`,

  instagram: `Platform: Instagram Reels
- Title: Short, punchy (under 50 chars). Use an emoji.
- Description: 2-3 short lines with line breaks. Include a clear CTA. End with 15-20 relevant hashtags mixing popular (#reels #viral) and niche topic tags. Do NOT claim "under 60 seconds" — use the actual video duration.
- Tags: Extract the hashtag words (without #) as the tags array.
- First comment hook: A save/share prompt that creates FOMO or urgency.
- No chapters needed.`,

  x: `Platform: X (Twitter)
- Title: The topic name only (very short).
- Description: A single compelling tweet-length hook (under 280 chars) that would make someone click. Include 1-2 relevant hashtags inline.
- Tags: 3-5 hashtag keywords (without #).
- First comment hook: A follow-up reply tweet that adds value or asks for engagement.
- No chapters needed.`,
};

export class PublisherAgent {
  /**
   * AI-powered metadata generation using the actual script content.
   * Falls back to hardcoded templates if Gemini fails.
   */
  async generateMetadata(
    topic: string,
    script: Script | null | undefined,
    platform: Platform,
    researchData?: string,
    /** Charges the metadata call to the draft it describes. */
    draftId?: string
  ): Promise<PublishMetadata> {
    try {
      return await this.generateWithAI(topic, script, platform, researchData, draftId);
    } catch (err) {
      logger.warn({ error: (err as Error).message, platform }, "AI metadata generation failed — using fallback");
      return this.generateFallback(topic, platform, researchData);
    }
  }

  private async generateWithAI(
    topic: string,
    script: Script | null | undefined,
    platform: Platform,
    researchData?: string,
    draftId?: string
  ): Promise<PublishMetadata> {
    // Build scene summary with real timestamps if available
    const sceneSummary = script
      ? script.scenes.map((s) => {
          const mins = Math.floor(s.visual.timestamp / 60);
          const secs = Math.round(s.visual.timestamp % 60);
          const ts = `${mins}:${String(secs).padStart(2, "0")}`;
          return `[${ts}] Scene ${s.sceneId}: ${s.audio.text.slice(0, 100)}`;
        }).join("\n")
      : "No timeline details available.";

    const totalDuration = script ? Math.round(script.meta.totalSeconds) : 60;
    const sceneCount = script ? script.scenes.length : 5;
    const researchSnippet = researchData ? `\nResearch context (first 500 chars):\n${researchData.slice(0, 500)}` : "";

    // Note: Publisher's "platform" (youtube/instagram/x — a distribution destination) is a
    // different axis than agentMemory's "platform" scope (tiktok_reels/youtube_shorts/linkedin/
    // general — a pacing target from pipeline/platformSpec), so lessons here are scoped by agent
    // only, not cross-filtered by distribution platform.
    const lessonsBlock = formatLessonsBlock(getRelevantLessons({ agent: "publisher" }, 5));

    const result = await callGemini<PublishMetadata>({
      agentName: "publisher",
      action: "generate_metadata",
      draftId,
      contents: `You are a social media SEO specialist. Generate publishing metadata for a ${totalDuration}-second short-form video.

${PLATFORM_INSTRUCTIONS[platform]}

Video topic: "${topic}"
Total duration: ${totalDuration} seconds
Scene count: ${sceneCount}

Script timeline:
${sceneSummary}
${researchSnippet}
${lessonsBlock}

Generate metadata that maximizes discoverability and engagement for this specific content. The title and description must reflect what this video is ACTUALLY about — not generic filler.`,
      responseSchema: PUBLISH_GEMINI,
    }, PublishMetadataSchema);

    return result;
  }

  /**
   * Hardcoded fallback — used when Gemini is unavailable.
   * Kept intentionally simple as a safety net.
   */
  private generateFallback(topic: string, platform: Platform, researchData?: string): PublishMetadata {
    const slug = topic.trim();
    const words = slug.split(/\s+/).filter((w) => w.length > 2);
    const year = new Date().getFullYear();

    switch (platform) {
      case "youtube":
        return {
          title: `${slug} — Full Breakdown (${year})`,
          description: `In this video, we take a deep dive into ${slug}.\n\n${researchData?.slice(0, 200) ?? ""}\n\n#${words.join("")} #explained`,
          tags: words.map((w) => w.toLowerCase()).filter((w) => w.length > 2),
          firstCommentHook: `What part of ${slug} surprised you the most? Drop a comment!`,
        };
      case "instagram":
        return {
          title: `✨ ${slug}`,
          description: `Everything you need to know 👇\n\n${words.map((w) => `#${w.toLowerCase()}`).join(" ")} #reels #viral`,
          tags: words.map((w) => w.toLowerCase()),
          firstCommentHook: `Save this for later 🔖 and follow for daily breakdowns!`,
        };
      case "x":
      default:
        return {
          title: slug,
          description: `${slug} explained 🧵👇`,
          tags: words.slice(0, 5).map((w) => w.toLowerCase()),
          firstCommentHook: `RT if you found this useful. More threads coming.`,
        };
    }
  }
}
