import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { z } from "zod";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const FLASH_MODEL = "gemini-2.5-flash";

const SceneSchema = z.object({
  sceneId: z.number(),
  text: z.string(),
  visualCue: z.string(),
  durationEstimate: z.number(),
  actionMarker: z.enum(["zoom_in", "zoom_out", "none"]),
});

const ScriptSchema = z.array(SceneSchema);

type Scene = z.infer<typeof SceneSchema>;

const StyleEnum = z.enum([
  "Minimalist Tech Review",
  "High-Energy Shorts Style",
  "Documentary Essay",
]);

type Style = z.infer<typeof StyleEnum>;

const AnalysisSchema = z.object({
  classification: StyleEnum,
  rationale: z.string(),
});

const ANALYSIS_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    classification: {
      type: Type.STRING,
      enum: ["Minimalist Tech Review", "High-Energy Shorts Style", "Documentary Essay"],
    },
    rationale: { type: Type.STRING },
  },
  required: ["classification", "rationale"],
};

const SCENE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    sceneId: { type: Type.NUMBER },
    text: { type: Type.STRING },
    visualCue: { type: Type.STRING },
    durationEstimate: { type: Type.NUMBER },
    actionMarker: { type: Type.STRING, enum: ["zoom_in", "zoom_out", "none"] },
  },
  required: ["sceneId", "text", "visualCue", "durationEstimate", "actionMarker"],
};

const SCRIPT_RESPONSE_SCHEMA: Schema = {
  type: Type.ARRAY,
  items: SCENE_SCHEMA,
};

export class VideoOrchestrator {
  async analyzeResearch(fileContent: string): Promise<{
    classification: Style;
    rationale: string;
  }> {
    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `Analyze this text's structure and density, then classify it as exactly one of: "Minimalist Tech Review", "High-Energy Shorts Style", or "Documentary Essay". Provide a classification and a rationale of exactly 2 sentences.

Text:
${fileContent}`,
      config: {
        responseMimeType: "application/json",
        responseSchema: ANALYSIS_RESPONSE_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in analyzeResearch response");

    return AnalysisSchema.parse(JSON.parse(jsonMatch[0]));
  }

  async generateScript(
    fileContent: string,
    style: string
  ): Promise<Scene[]> {
    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `You are a video script writer. Using the style "${style}", distill the following research into a word-for-word video narration script.

Research:
${fileContent}`,
      config: {
        responseMimeType: "application/json",
        responseSchema: SCRIPT_RESPONSE_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error("No JSON array in generateScript response");

    return ScriptSchema.parse(JSON.parse(jsonMatch[0]));
  }
}
