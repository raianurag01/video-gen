import { GoogleGenAI } from "@google/genai";

let instance: GoogleGenAI | null = null;

/**
 * Shared client factory for GoogleGenAI.
 * Instantiates the client lazily using GEMINI_API_KEY from environment.
 */
export function getGeminiClient(): GoogleGenAI {
  if (!instance) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is not set");
    }
    instance = new GoogleGenAI({ apiKey });
  }
  return instance;
}

/**
 * Returns the configured model name, allowing env override and A/B testing.
 */
export function getModelName(): string {
  return process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
}

/** @deprecated Use getModelName() for dynamic resolution. Kept for backward compat. */
export const FLASH_MODEL = "gemini-2.5-flash";
