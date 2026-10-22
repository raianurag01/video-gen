import { z } from "zod";
import type { Script } from "./scriptWriter";
import type { StyleType } from "../pipeline/db";
import { resolveIcon } from "../services/iconify";
import { generateLineArt } from "../services/imageGen";
import { vectorizeIllustration } from "../services/vectorize";
import { getArtStyleSpec } from "../pipeline/artStyleSpec";
import { getRelevantLessons, formatLessonsBlock } from "../pipeline/agentMemory";
import { callGemini } from "../core/geminiRetry";
import { zodToGemini } from "../core/zodToGemini";
import { extractJson } from "../core/extractJson";
import { getGeminiClient, getModelName } from "../core/gemini";
import { logger } from "../core/logger";
import { musicBriefFor, videoFormatOf, formatLabel, type VideoFormat } from "../pipeline/musicBrief";
import { mapWithConcurrency } from "../core/concurrency";

const STYLE_IDS = ["presenter", "whiteboard", "typography", "stock_footage"] as const;

// ── Recommendation ──────────────────────────────────────────────────────────
const StyleRecommendationSchema = z.object({
  styleId: z.enum(STYLE_IDS),
  rationale: z.string(),
});
export type StyleRecommendation = z.infer<typeof StyleRecommendationSchema>;

const RECOMMENDATION_GEMINI = zodToGemini(StyleRecommendationSchema);

// ── Per-style plans ──
export interface StockKeywordPlan {
  styleId: "stock_footage";
  scenes: { sceneId: number; keyword: string }[];
}

export interface TypographyPlan {
  styleId: "typography";
  scenes: { sceneId: number; emphasis: string[] }[];
}

export interface WhiteboardCard {
  keyword: string;
  text: string;
  illustration?: string;
  image?: string;
  svgFile?: string;
  svg?: string;
}
export interface WhiteboardPlan {
  styleId: "whiteboard";
  scenes: { sceneId: number; cards: WhiteboardCard[] }[];
}

const WhiteboardPlanZod = z.object({
  scenes: z.array(z.object({
    sceneId: z.number(),
    illustration: z.string(),
    caption: z.string(),
  })),
});
const WHITEBOARD_PLAN_GEMINI = zodToGemini(WhiteboardPlanZod);

// ── Stock keyword extraction schemas ──
const StockKeywordsZod = z.object({
  scenes: z.array(z.object({
    sceneId: z.number(),
    keyword: z.string(),
  })),
});
const STOCK_KEYWORDS_GEMINI = zodToGemini(StockKeywordsZod);

// Sync fallback for when Gemini keyword extraction fails
const STOCK_HINTS = [
  "technology", "data", "chart", "growth", "money", "network", "ai", "robot",
  "brain", "city", "nature", "science", "space", "code", "business", "team",
  "energy", "ocean", "future", "medicine",
];

function stopWords(): Set<string> {
  const hostA = (process.env.HOST_A_NAME || "Kamal").toLowerCase();
  const hostB = (process.env.HOST_B_NAME || "Anurag").toLowerCase();
  return new Set([
    hostA, hostB,
    "gestures", "gesture", "gesturing", "smiles", "smiling", "leaning",
    "warmly", "explaining", "raised", "hand", "pointing", "nodding",
    "turns", "looks", "camera", "scene", "avatar",
    "have", "what", "when", "where", "which", "that", "this", "these", "those",
    "absolutely", "precisely", "exactly", "actually", "really", "indeed",
    "basically", "literally", "honestly", "essentially", "definitely",
    "wonder", "wondering", "wondered", "imagine", "picture", "think", "thinking",
    "know", "known", "knew", "mean", "means", "meant", "going", "gonna",
    "want", "wanted", "need", "needed", "thing", "things", "here's", "there's",
    "let's", "isn't", "doesn't", "wasn't", "aren't", "didn't", "couldn't",
    "wouldn't", "shouldn't", "question", "right", "well", "okay", "with",
    "from", "into", "just", "only", "even", "like", "some", "more", "most",
    "much", "many", "part", "over", "then", "than", "also", "again", "back",
  ]);
}

function firstMeaningfulWord(text: string, excluded = stopWords()): string {
  const words = text.toLowerCase().replace(/[^a-z\s]/g, " ").match(/\b[a-z]{4,}\b/g) ?? [];
  const hit = words.find((w) => !excluded.has(w));
  return hit ?? "abstract";
}

function fallbackKeyword(text: string): string {
  const hay = text.toLowerCase();
  const hit = STOCK_HINTS.find((k) => hay.includes(k));
  return hit ?? firstMeaningfulWord(text, stopWords());
}

export class StyleDirectorAgent {
  async recommendStyle(topic: string, script: Script, draftId?: string): Promise<StyleRecommendation> {
    const summary = script.scenes
      .slice(0, 12)
      .map((s) => `- ${s.audio.text}`)
      .join("\n");

    return callGemini<StyleRecommendation>({
      draftId,
      agentName: "styleDirector",
      action: "recommend_style",
      contents: `Pick the single best video style for this short-form video, then justify it in ONE sentence.

Styles:
- presenter: a talking on-screen host/avatar explaining to camera. Best for personal takes, opinion, authority, announcements.
- whiteboard: hand-drawn doodles + text drawn on a white canvas. Best for teaching a concept, how-it-works explainers, step-by-step.
- typography: bold animated words over a motion background, no face. Best for punchy hooks, quotes, lists, fast facts.
- stock_footage: real cinematic footage clips with captions. Best for storytelling, documentary, emotional or scene-driven topics.

Topic: ${topic}

Script lines:
${summary}`,
      responseSchema: RECOMMENDATION_GEMINI,
    }, StyleRecommendationSchema);
  }

  async recommendStyleFromResearch(researchText: string, draftId?: string): Promise<StyleRecommendation> {
    const snippet = researchText.trim().slice(0, 4000);
    return callGemini<StyleRecommendation>({
      draftId,
      agentName: "styleDirector",
      action: "recommend_style_research",
      contents: `Pick the single best video style for a short-form video made from the research below, then justify it in ONE sentence.

Styles:
- presenter: a talking on-screen host/avatar explaining to camera. Best for personal takes, opinion, authority, announcements.
- whiteboard: hand-drawn doodles + text drawn on a white canvas. Best for teaching a concept, how-it-works explainers, step-by-step.
- typography: bold animated words over a motion background, no face. Best for punchy hooks, quotes, lists, fast facts.
- stock_footage: real cinematic footage clips with captions. Best for storytelling, documentary, emotional or scene-driven topics.

Research:
${snippet}`,
      responseSchema: RECOMMENDATION_GEMINI,
    }, StyleRecommendationSchema);
  }

  /**
   * AI-powered stock keyword extraction per scene.
   * Falls back to local dictionary if Gemini call fails.
   */
  async buildStockKeywords(script: Script, draftId?: string): Promise<StockKeywordPlan> {
    const sceneSummaries = script.scenes.map((s) => ({
      sceneId: s.sceneId,
      narration: s.audio.text.slice(0, 200),
    }));

    try {
      const result = await callGemini<z.infer<typeof StockKeywordsZod>>({
      draftId,
      agentName: "styleDirector",
      action: "stock_keywords",
        contents: `You are a stock footage search specialist. For each scene, pick the SINGLE best Pexels search keyword (1-2 words, concrete, visual) that would find a background video clip matching the narration's topic.

Rules:
- Keywords must be visually concrete (e.g. "laboratory beakers", "city skyline", "running athlete") — never abstract concepts.
- Never use person names, pronouns, or verbs as keywords.
- Each keyword should be unique across scenes when possible.

Scenes:
${JSON.stringify(sceneSummaries, null, 2)}`,
        responseSchema: STOCK_KEYWORDS_GEMINI,
      }, StockKeywordsZod);

      // Validate we got keywords for all scenes
      const byId = new Map(result.scenes.map((s) => [s.sceneId, s.keyword]));
      return {
        styleId: "stock_footage",
        scenes: script.scenes.map((s) => ({
          sceneId: s.sceneId,
          keyword: byId.get(s.sceneId) || fallbackKeyword(s.audio.text),
        })),
      };
    } catch (err) {
      logger.warn({ error: (err as Error).message }, "AI keyword extraction failed — using fallback");
      return {
        styleId: "stock_footage",
        scenes: script.scenes.map((s) => ({
          sceneId: s.sceneId,
          keyword: fallbackKeyword(s.audio.text),
        })),
      };
    }
  }

  buildTypographyPlan(script: Script): TypographyPlan {
    return {
      styleId: "typography",
      scenes: script.scenes.map((s) => {
        const emphasis = (s.audio.emphasis && s.audio.emphasis.length > 0)
          ? s.audio.emphasis
          : s.audio.text.split(/\s+/).filter((w) => /[A-Z0-9]/.test(w) && w.length > 3).slice(0, 3);
        return { sceneId: s.sceneId, emphasis };
      }),
    };
  }

  /**
   * The background-score prompt. Tone and genre come from what the script is
   * about and pacing from its format (long or short); the render style plays
   * no part. `styleType` only scopes which past lessons apply.
   */
  async buildMusicBrief(
    topic: string,
    script: Script,
    styleType: StyleType,
    draftId?: string,
    format: VideoFormat = videoFormatOf(script.meta?.totalSeconds ?? 0)
  ): Promise<string> {
    const narration = script.scenes.map((s) => s.audio.text).join(" ");
    const summary = script.scenes.slice(0, 10).map((s) => s.audio.text).join(" ").slice(0, 900);
    const base = musicBriefFor(topic, narration, format);
    try {
      const result = await callGemini<{ prompt: string }>({
      draftId,
      agentName: "styleDirector",
      action: "music_brief",
        contents: `You are a music director choosing the background score for a ${formatLabel(format)} video.

Starting brief, from the topic's subject matter and the video's length: ${base}

Video topic: ${topic}
Narration excerpt: ${summary}

Write ONE vivid instrumental music prompt (2-3 sentences) that a music-generation model can use to compose the background score. Keep the starting brief's pacing, which is set by the video's length, but tailor the mood and instrumentation to THIS topic's emotional tone (e.g. mysterious, uplifting, tense, nostalgic). It MUST be purely instrumental (no vocals) and sit UNDER a spoken narration (not too busy, leave sonic space for a voice). Respond with ONLY a JSON object: { "prompt": "your music prompt here" }.
${formatLessonsBlock(getRelevantLessons({ styleType, agent: "styleDirector" }, 3))}`,
        responseSchema: zodToGemini(z.object({ prompt: z.string() })),
      });
      return result.prompt && result.prompt.length > 10 ? result.prompt : base;
    } catch (err) {
      logger.warn({ error: (err as Error).message }, "Music brief generation failed — using fallback");
      return base;
    }
  }

  async buildWhiteboardPlan(script: Script, artStyle?: string, draftId?: string): Promise<WhiteboardPlan> {
    const artSpec = getArtStyleSpec(artStyle);
    const scenes = script.scenes.map((s) => ({
      sceneId: s.sceneId,
      text: s.audio.text,
      visual: s.visual.action,
    }));

    const parsed = await callGemini<z.infer<typeof WhiteboardPlanZod>>({
      draftId,
      agentName: "styleDirector",
      action: "whiteboard_plan",
      contents: `You are a whiteboard-explainer storyboard artist. For each scene, describe ONE concrete illustration a whiteboard artist would draw by hand to represent that line, plus a short caption.

Rules:
- "illustration": a vivid, CONCRETE, drawable scene or object — describe exactly what should appear in the drawing (subject + a little context), the kind of thing that reads clearly as a single black-line doodle. Prefer a specific on-topic scene over a generic symbol (e.g. for a capsule hotel: "a person sleeping peacefully inside a small capsule-hotel sleeping pod"; for a PC bang: "a focused gamer wearing a headset at a desktop PC with a big monitor"). One sentence. Depict a physical scene/object — never abstract concepts, never text/words in the drawing.
- CRITICAL — never describe a labeled diagram, chart, staircase-with-labeled-steps, flowchart, or anything with named parts/steps written on it (e.g. NOT "a staircase where each step is labeled with a skill name"). Those descriptions push the image model to draw text into the picture, which becomes illegible once traced. Instead pick ONE single concrete moment or object that captures the idea visually without needing labels (e.g. instead of "a labeled 5-step skill staircase," use "a person confidently climbing a tall staircase toward a glowing star at the top").
- "caption": a very short (2-5 word) hand-written phrase to write beside the drawing, drawn from the scene's actual content. This caption is drawn separately by the video stage — never mention it or any other words inside the "illustration" description itself.
- Return every sceneId given, in order.
${formatLessonsBlock(getRelevantLessons({ styleType: "whiteboard", agent: "styleDirector" }, 3))}

Scenes:
${JSON.stringify(scenes, null, 2)}`,
      responseSchema: WHITEBOARD_PLAN_GEMINI,
    }, WhiteboardPlanZod);

    // Guarantee coverage: any scene the model dropped gets a fallback
    const excluded = stopWords();
    const byId = new Map(parsed.scenes.map((s) => [s.sceneId, s]));

    // Warn if model returned mismatched IDs
    const matchRate = script.scenes.filter((s) => byId.has(s.sceneId)).length / script.scenes.length;
    if (matchRate < 0.5) {
      logger.warn({ matchRate: Math.round(matchRate * 100) + "%" }, "Whiteboard plan: >50% scene IDs unmatched — possible index mismatch from model");
    }

    const outScenes = script.scenes.map((s) => {
      const hit = byId.get(s.sceneId);
      // The script already says what to show: visual.action is a concrete
      // present-tense description, visual.asset names the subject in 2-4 words.
      // Both fall back ahead of the spoken line, which describes nothing
      // visual — handing an image model a sentence of narration is how a scene
      // ends up as generic symbols and drawn-in text.
      const keyword = s.visual.asset?.trim() || firstMeaningfulWord(s.audio.text, excluded);
      return {
        sceneId: s.sceneId,
        cards: [{
          keyword,
          text: hit?.caption || s.audio.text.split(/\s+/).slice(0, 4).join(" "),
          illustration: hit?.illustration || s.visual.action?.trim() || s.audio.text,
        }] as WhiteboardCard[],
      };
    });

    // Generate illustrations with bounded concurrency
    const allCards = outScenes.flatMap((sc) => sc.cards);
    const imgLessons = getRelevantLessons({ styleType: "whiteboard", agent: "imageGen" }, 2).join(" ");
    const CONSISTENCY_ANCHOR =
      "Consistency: this is ONE illustration in a matching series — keep a uniform, even line weight, " +
      "the same simple rounded proportions for any people or characters (basic friendly stick-figure style), " +
      "and the same minimal level of detail across the whole set, as if one artist drew them all in a single sitting.";
    const extraGuidance = [imgLessons, CONSISTENCY_ANCHOR].filter(Boolean).join(" ");

    await mapWithConcurrency(allCards, 3, async (c) => {
      const img = c.illustration ? await generateLineArt(c.illustration, { extraGuidance: extraGuidance || undefined, strokeLook: artSpec.promptModifier, draftId }) : null;
      if (img) {
        c.image = img;
        const svgFile = await vectorizeIllustration(img);
        if (svgFile) c.svgFile = svgFile;
        return;
      }
      const svg = await resolveIcon(c.keyword);
      if (svg) c.svg = svg;
    }, false); // collect-all mode: don't fail the whole plan if one image fails

    return { styleId: "whiteboard", scenes: outScenes };
  }
}
