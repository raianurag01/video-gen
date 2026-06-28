import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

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

export class Narrator {
  private client: Anthropic;

  constructor() {
    this.client = new Anthropic();
  }

  async narrate(scenes: Scene[], style: string): Promise<NarrationOutput> {
    const voiceHint = STYLE_VOICE_HINTS[style] ?? "neutral and clear";

    const response = await this.client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [
        {
          role: "user",
          content: `You are a professional voiceover director. Convert each scene's text into narration optimized for text-to-speech.

Voice style: ${voiceHint}

For each scene produce:
- ssml: the text wrapped in basic SSML tags (<speak>, <break>, <emphasis>) for TTS engines
- plainText: clean readable version without tags
- pace: "slow" | "medium" | "fast" based on durationEstimate vs text length
- emphasis: array of key words to stress

Reply with valid JSON only:
{
  "style": string,
  "lines": [{"sceneId": number, "ssml": string, "plainText": string, "pace": "slow"|"medium"|"fast", "emphasis": string[]}],
  "totalEstimatedSeconds": number
}

Scenes:
${JSON.stringify(scenes, null, 2)}`,
        },
      ],
    });

    const raw =
      response.content[0].type === "text" ? response.content[0].text : "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in narrate response");

    return NarrationOutputSchema.parse(JSON.parse(jsonMatch[0]));
  }

  async refineLine(
    line: NarratedLine,
    instruction: string
  ): Promise<NarratedLine> {
    const response = await this.client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 512,
      messages: [
        {
          role: "user",
          content: `Refine this narration line per the instruction. Reply with valid JSON only matching the same shape.

Instruction: ${instruction}

Line:
${JSON.stringify(line, null, 2)}`,
        },
      ],
    });

    const raw =
      response.content[0].type === "text" ? response.content[0].text : "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in refineLine response");

    return NarratedLineSchema.parse(JSON.parse(jsonMatch[0]));
  }
}
