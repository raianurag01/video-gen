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
  // gemini-2.5-flash still appears in ListModels but returns 404 for keys that
  // were not already using it ("no longer available to new users"), so it is not
  // a safe default any more. 3.6-flash is Google's named replacement and the
  // cheaper of the two successors priced in pricingCatalog.ts — but it bills
  // about 10x 2.5-flash per token, so the per-video cost moved with it.
  return process.env.GEMINI_MODEL ?? "gemini-3.6-flash";
}

/** @deprecated Use getModelName() for dynamic resolution. Kept for backward compat. */
export const FLASH_MODEL = "gemini-3.6-flash";
