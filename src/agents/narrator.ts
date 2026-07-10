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

type Scene = z.infer<typeof SceneSchema>;

const NarratedLineSchema = z.object({
  sceneId: z.number(),
  ssml: z.string(),
  plainText: z.string(),
  pace: z.enum(["slow", "medium", "fast"]),
  emphasis: z.array(z.string()),
});

const NarrationOutputSchema = z.object({
  style: z.string(),
  lines: z.array(NarratedLineSchema),
  totalEstimatedSeconds: z.number(),
});

type NarratedLine = z.infer<typeof NarratedLineSchema>;
export type NarrationOutput = z.infer<typeof NarrationOutputSchema>;

const STYLE_VOICE_HINTS: Record<string, string> = {
  "Minimalist Tech Review": "calm, measured, authoritative — short pauses between clauses",
  "High-Energy Shorts Style": "punchy, fast, enthusiastic — strong emphasis on key words",
  "Documentary Essay": "reflective, warm, unhurried — let statements breathe",
};

const NARRATED_LINE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    sceneId: { type: Type.NUMBER },
    ssml: { type: Type.STRING },
    plainText: { type: Type.STRING },
    pace: { type: Type.STRING, enum: ["slow", "medium", "fast"] },
    emphasis: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ["sceneId", "ssml", "plainText", "pace", "emphasis"],
};

const NARRATION_OUTPUT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    style: { type: Type.STRING },
    lines: { type: Type.ARRAY, items: NARRATED_LINE_SCHEMA },
    totalEstimatedSeconds: { type: Type.NUMBER },
  },
  required: ["style", "lines", "totalEstimatedSeconds"],
};

export class Narrator {
  async narrate(scenes: Scene[], style: string): Promise<NarrationOutput> {
    const voiceHint = STYLE_VOICE_HINTS[style] ?? "neutral and clear";

    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `You are a professional voiceover director. Convert each scene's text into narration optimized for text-to-speech.

Voice style: ${voiceHint}

For each scene produce:
- ssml: the text wrapped in basic SSML tags (<speak>, <break>, <emphasis>) for TTS engines
- plainText: clean readable version without tags
- pace: "slow" | "medium" | "fast" based on durationEstimate vs text length
- emphasis: array of key words to stress

Scenes:
${JSON.stringify(scenes, null, 2)}`,
      config: {
        responseMimeType: "application/json",
        responseSchema: NARRATION_OUTPUT_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in narrate response");

    return NarrationOutputSchema.parse(JSON.parse(jsonMatch[0]));
  }

  async refineLine(
    line: NarratedLine,
    instruction: string
  ): Promise<NarratedLine> {
    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `Refine this narration line per the instruction. Return the same shape.

Instruction: ${instruction}

Line:
${JSON.stringify(line, null, 2)}`,
      config: {
        responseMimeType: "application/json",
        responseSchema: NARRATED_LINE_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in refineLine response");

    return NarratedLineSchema.parse(JSON.parse(jsonMatch[0]));
  }
}
