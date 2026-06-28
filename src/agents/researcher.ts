import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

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

export class Researcher {
  private client: Anthropic;

  constructor() {
    this.client = new Anthropic();
  }

  async research(topic: string): Promise<ResearchOutput> {
    const response = await this.client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 2048,
      messages: [
        {
          role: "user",
          content: `Research the following topic for a video script. Extract concrete facts, statistics, quotes, and context.

Reply with valid JSON only, matching:
{
  "topic": string,
  "summary": string,
  "facts": [{"factId": number, "claim": string, "relevanceScore": number (0-1), "category": "statistic"|"quote"|"context"|"technical"|"example"}],
  "suggestedAngle": string
}

Topic: ${topic}`,
        },
      ],
    });

    const raw =
      response.content[0].type === "text" ? response.content[0].text : "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in research response");

    return ResearchOutputSchema.parse(JSON.parse(jsonMatch[0]));
  }

  async deepenFact(fact: ResearchFact, context: string): Promise<string> {
    const response = await this.client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 512,
      messages: [
        {
          role: "user",
          content: `Expand on this fact for a video script, given the context. Return plain text only, 2-4 sentences max.

Fact: ${fact.claim}
Context: ${context}`,
        },
      ],
    });

    return response.content[0].type === "text" ? response.content[0].text.trim() : "";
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
