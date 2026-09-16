import { Type, type Schema } from "@google/genai";
import { z } from "zod";

/**
 * Automatically converts a Zod schema into a Gemini-compatible Schema object,
 * avoiding the need to maintain duplicate types and manual schema definitions.
 */
export function zodToGemini(zodSchema: z.ZodTypeAny): Schema {
  if (!zodSchema) {
    return { type: Type.STRING };
  }
  const def = (zodSchema as any)._def;
  const typeName = def?.typeName;

  if (zodSchema instanceof z.ZodString || typeName === "ZodString") {
    return { type: Type.STRING };
  }
  if (zodSchema instanceof z.ZodNumber || typeName === "ZodNumber") {
    return { type: Type.NUMBER };
  }
  if (zodSchema instanceof z.ZodBoolean || typeName === "ZodBoolean") {
    return { type: Type.BOOLEAN };
  }
  // Without this a literal fell through to STRING, so `z.literal(1)` came back
  // as "1" and failed validation on every response.
  if (zodSchema instanceof z.ZodLiteral || typeName === "ZodLiteral") {
    const value = (zodSchema as any).value ?? def?.value ?? def?.values?.[0];
    if (typeof value === "number") return { type: Type.NUMBER };
    if (typeof value === "boolean") return { type: Type.BOOLEAN };
    return { type: Type.STRING, enum: [String(value)] };
  }
  if (zodSchema instanceof z.ZodEnum || typeName === "ZodEnum") {
    return { type: Type.STRING, enum: def?.values ?? (zodSchema as any).options };
  }
  if (zodSchema instanceof z.ZodArray || typeName === "ZodArray") {
    const itemSchema = (zodSchema as any).element ?? def?.type;
    return {
      type: Type.ARRAY,
      items: zodToGemini(itemSchema),
    };
  }
  if (zodSchema instanceof z.ZodObject || typeName === "ZodObject") {
    const properties: Record<string, Schema> = {};
    const required: string[] = [];
    const shape = (zodSchema as any).shape ?? (typeof def?.shape === "function" ? def.shape() : def?.shape) ?? {};

    for (const [key, value] of Object.entries(shape)) {
      const val = value as z.ZodTypeAny;
      const valDef = (val as any)?._def;
      const isOptional =
        val instanceof z.ZodOptional ||
        val instanceof z.ZodNullable ||
        valDef?.typeName === "ZodOptional" ||
        valDef?.typeName === "ZodNullable";

      properties[key] = zodToGemini(val);
      if (!isOptional) {
        required.push(key);
      }
    }

    return {
      type: Type.OBJECT,
      properties,
      required: required.length > 0 ? required : undefined,
    };
  }
  if (
    zodSchema instanceof z.ZodOptional ||
    zodSchema instanceof z.ZodNullable ||
    typeName === "ZodOptional" ||
    typeName === "ZodNullable"
  ) {
    return zodToGemini((zodSchema as any).unwrap?.() ?? def?.innerType);
  }

  // Handle wrapped schemas (e.g. effects, refinements, default values)
  if (def?.innerType) {
    return zodToGemini(def.innerType);
  }
  if (def?.schema) {
    return zodToGemini(def.schema);
  }

  return { type: Type.STRING };
}
