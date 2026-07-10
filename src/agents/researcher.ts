import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { z } from "zod";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const FLASH_MODEL = "gemini-2.5-flash";

const ResearchFactSchema = z.object({
  factId: z.number(),
  claim: z.string(),
  relevanceScore: z.number().min(0).max(1),
  category: z.enum(["statistic", "quote", "context", "technical", "example"]),
});

const ResearchOutputSchema = z.object({
  topic: z.string(),
  summary: z.string(),
  facts: z.array(ResearchFactSchema),
  suggestedAngle: z.string(),
});

type ResearchFact = z.infer<typeof ResearchFactSchema>;
type ResearchOutput = z.infer<typeof ResearchOutputSchema>;

const RESEARCH_OUTPUT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    topic: { type: Type.STRING },
    summary: { type: Type.STRING },
    facts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          factId: { type: Type.NUMBER },
          claim: { type: Type.STRING },
          relevanceScore: { type: Type.NUMBER },
          category: {
            type: Type.STRING,
            enum: ["statistic", "quote", "context", "technical", "example"],
          },
        },
        required: ["factId", "claim", "relevanceScore", "category"],
      },
    },
    suggestedAngle: { type: Type.STRING },
  },
  required: ["topic", "summary", "facts", "suggestedAngle"],
};

export class Researcher {
  async research(topic: string): Promise<ResearchOutput> {
    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `Research the following topic for a video script. Extract concrete facts, statistics, quotes, and context.

Topic: ${topic}`,
      config: {
        responseMimeType: "application/json",
        responseSchema: RESEARCH_OUTPUT_SCHEMA,
      },
    });

    const raw = response.text ?? "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in research response");

    return ResearchOutputSchema.parse(JSON.parse(jsonMatch[0]));
  }

  async deepenFact(fact: ResearchFact, context: string): Promise<string> {
    const response = await ai.models.generateContent({
      model: FLASH_MODEL,
      contents: `Expand on this fact for a video script, given the context. Return plain text only, 2-4 sentences max.

Fact: ${fact.claim}
Context: ${context}`,
    });

    return (response.text ?? "").trim();
  }

  async toFileContent(output: ResearchOutput): Promise<string> {
    const lines: string[] = [
      `TOPIC: ${output.topic}`,
      ``,
      `SUMMARY: ${output.summary}`,
      ``,
      `SUGGESTED ANGLE: ${output.suggestedAngle}`,
      ``,
      `FACTS:`,
      ...output.facts.map(
        (f) =>
          `[${f.factId}] (${f.category}, relevance: ${f.relevanceScore}) ${f.claim}`
      ),
    ];
    return lines.join("\n");
  }
}
