import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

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

export class VideoOrchestrator {
  private client: Anthropic;

  constructor() {
    this.client = new Anthropic();
  }

  async analyzeResearch(fileContent: string): Promise<{
    classification: Style;
    rationale: string;
  }> {
    const response = await this.client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 300,
      messages: [
        {
          role: "user",
          content: `Analyze this text's structure and density, then classify it as exactly one of: "Minimalist Tech Review", "High-Energy Shorts Style", or "Documentary Essay". Reply with valid JSON only, matching: {"classification": "<one of the three>", "rationale": "<exactly 2 sentences>"}

Text:
${fileContent}`,
        },
      ],
    });

    const raw =
      response.content[0].type === "text" ? response.content[0].text : "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in analyzeResearch response");

    return AnalysisSchema.parse(JSON.parse(jsonMatch[0]));
  }

  async generateScript(
    fileContent: string,
    style: string
  ): Promise<Scene[]> {
    const response = await this.client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 2048,
      messages: [
        {
          role: "user",
          content: `You are a video script writer. Using the style "${style}", distill the following research into a word-for-word video narration script.

Return a JSON array only — no explanation. Each element must match:
{"sceneId": number, "text": string, "visualCue": string, "durationEstimate": number, "actionMarker": "zoom_in"|"zoom_out"|"none"}

Research:
${fileContent}`,
        },
      ],
    });

    const raw =
      response.content[0].type === "text" ? response.content[0].text : "";
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error("No JSON array in generateScript response");

    return ScriptSchema.parse(JSON.parse(jsonMatch[0]));
  }
}
