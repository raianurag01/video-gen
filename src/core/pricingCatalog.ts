import { logger } from "./logger";

export interface ProviderRateConfig {
  provider: string;               // e.g. "gemini", "elevenlabs", "firefly", "heygen", "compute", "custom"
  modelOrAction: string;          // e.g. "gemini-2.5-flash", "elevenlabs_tts", "ffmpeg_render"
  unitType: 'input_tokens' | 'output_tokens' | 'characters' | 'images' | 'seconds' | 'credits' | 'requests';
  pricePerUnitUsd: number;        // e.g. 0.000000075 for per-input-token ($0.075 / 1M)
  displayName?: string;
  notes?: string;
  /**
   * Last day (UTC, YYYY-MM-DD) that pricePerUnitUsd applies, for a promotional
   * price. After it, the rate is listPricePerUnitUsd.
   */
  validUntil?: string;
  listPricePerUnitUsd?: number;
}

// Standard Default Pricing Rates
const DEFAULT_RATES: ProviderRateConfig[] = [
  // Gemini LLMs ($ / token)
  { provider: "gemini", modelOrAction: "gemini-2.5-flash:input", unitType: "input_tokens", pricePerUnitUsd: 0.075 / 1_000_000, displayName: "Gemini 2.5 Flash (Input)" },
  { provider: "gemini", modelOrAction: "gemini-2.5-flash:output", unitType: "output_tokens", pricePerUnitUsd: 0.30 / 1_000_000, displayName: "Gemini 2.5 Flash (Output)" },
  { provider: "gemini", modelOrAction: "gemini-1.5-pro:input", unitType: "input_tokens", pricePerUnitUsd: 1.25 / 1_000_000, displayName: "Gemini 1.5 Pro (Input)" },
  { provider: "gemini", modelOrAction: "gemini-1.5-pro:output", unitType: "output_tokens", pricePerUnitUsd: 5.00 / 1_000_000, displayName: "Gemini 1.5 Pro (Output)" },
  // 2.5 Flash is closed to new API users, so GEMINI_MODEL points at these instead.
  { provider: "gemini", modelOrAction: "gemini-3.5-flash:input", unitType: "input_tokens", pricePerUnitUsd: 1.50 / 1_000_000, displayName: "Gemini 3.5 Flash (Input)" },
  { provider: "gemini", modelOrAction: "gemini-3.5-flash:output", unitType: "output_tokens", pricePerUnitUsd: 9.00 / 1_000_000, displayName: "Gemini 3.5 Flash (Output)" },
  // Promotional price until 2026-12-31; list price from 2027-01-01 is $1.50 in / $7.50 out.
  { provider: "gemini", modelOrAction: "gemini-3.6-flash:input", unitType: "input_tokens", pricePerUnitUsd: 0.75 / 1_000_000, validUntil: "2026-12-31", listPricePerUnitUsd: 1.50 / 1_000_000, displayName: "Gemini 3.6 Flash (Input)" },
  { provider: "gemini", modelOrAction: "gemini-3.6-flash:output", unitType: "output_tokens", pricePerUnitUsd: 3.75 / 1_000_000, validUntil: "2026-12-31", listPricePerUnitUsd: 7.50 / 1_000_000, displayName: "Gemini 3.6 Flash (Output)" },
  // Grounding with Google Search: $35 per 1,000 grounded requests, on top of tokens.
  { provider: "gemini", modelOrAction: "google_search_grounding", unitType: "requests", pricePerUnitUsd: 35 / 1_000, displayName: "Gemini Grounding with Google Search" },
  { provider: "gemini", modelOrAction: "gemini-2.5-flash-image", unitType: "images", pricePerUnitUsd: 0.03, displayName: "Gemini Image Generation" },

  // ElevenLabs
  { provider: "elevenlabs", modelOrAction: "tts", unitType: "characters", pricePerUnitUsd: 0.15 / 1_000, displayName: "ElevenLabs TTS Speech" },
  { provider: "elevenlabs", modelOrAction: "music", unitType: "requests", pricePerUnitUsd: 0.05, displayName: "ElevenLabs Music Composition" },
  // Scribe, at the top of its published per-hour range: confirm against your plan.
  { provider: "elevenlabs", modelOrAction: "stt", unitType: "seconds", pricePerUnitUsd: 0.40 / 3600, displayName: "ElevenLabs Speech-to-Text" },

  // Adobe Firefly
  { provider: "firefly", modelOrAction: "image_gen", unitType: "images", pricePerUnitUsd: 0.04, displayName: "Adobe Firefly Image" },

  // PixVerse bills in credits. $1 buys 225 on the Starter pack (5 x 5s v6 720p
  // clips at 9 credits/s); bigger packs are cheaper, so this errs high.
  { provider: "pixverse", modelOrAction: "credits", unitType: "credits", pricePerUnitUsd: 1 / 225, displayName: "PixVerse Video Credits" },

  // HeyGen Avatar Video
  { provider: "heygen", modelOrAction: "avatar_render", unitType: "seconds", pricePerUnitUsd: 0.10, displayName: "HeyGen Avatar Render" },

  // Local Compute / FFmpeg
  { provider: "compute", modelOrAction: "ffmpeg_render", unitType: "seconds", pricePerUnitUsd: 0.001, displayName: "Server Compute Time" },

  // Pexels Stock API
  { provider: "pexels", modelOrAction: "stock_search", unitType: "requests", pricePerUnitUsd: 0.00, displayName: "Pexels Stock API" },

  // ── xAI (Grok) ─────────────────────────────────────────────────────────────
  // Published list prices. Rates are stored in USD because that is how every
  // provider bills; everything user-facing converts to INR via USD_TO_INR_RATE.
  { provider: "xai", modelOrAction: "grok-imagine-video-1.5", unitType: "seconds", pricePerUnitUsd: 0.080, displayName: "xAI Imagine Video 1.5" },
  { provider: "xai", modelOrAction: "grok-imagine-video", unitType: "seconds", pricePerUnitUsd: 0.050, displayName: "xAI Imagine Video" },
  { provider: "xai", modelOrAction: "grok-imagine-image", unitType: "images", pricePerUnitUsd: 0.02, displayName: "xAI Imagine Image" },
  { provider: "xai", modelOrAction: "grok-imagine-image-2.0", unitType: "images", pricePerUnitUsd: 0.04, displayName: "xAI Imagine Image 2.0" },
  { provider: "xai", modelOrAction: "grok-imagine-image-quality", unitType: "images", pricePerUnitUsd: 0.05, displayName: "xAI Imagine Image (Quality)" },
  // STT is billed per hour of audio; stored per SECOND so a clip of any length
  // costs the right amount without the caller doing unit maths.
  { provider: "xai", modelOrAction: "stt", unitType: "seconds", pricePerUnitUsd: 0.10 / 3600, displayName: "xAI Speech-to-Text (REST)" },
  { provider: "xai", modelOrAction: "stt_streaming", unitType: "seconds", pricePerUnitUsd: 0.20 / 3600, displayName: "xAI Speech-to-Text (Streaming)" },
  { provider: "xai", modelOrAction: "tts", unitType: "characters", pricePerUnitUsd: 15.00 / 1_000_000, displayName: "xAI Text-to-Speech" },
  { provider: "xai", modelOrAction: "grok-4.6:input", unitType: "input_tokens", pricePerUnitUsd: 2.00 / 1_000_000, displayName: "Grok 4.6 (Input)" },
  { provider: "xai", modelOrAction: "grok-4.6:output", unitType: "output_tokens", pricePerUnitUsd: 6.00 / 1_000_000, displayName: "Grok 4.6 (Output)" },
  { provider: "xai", modelOrAction: "grok-4.3:input", unitType: "input_tokens", pricePerUnitUsd: 1.25 / 1_000_000, displayName: "Grok 4.3 (Input)" },
  { provider: "xai", modelOrAction: "grok-4.3:output", unitType: "output_tokens", pricePerUnitUsd: 2.50 / 1_000_000, displayName: "Grok 4.3 (Output)" },
];

// Fallback pricing when an unknown future service/model is encountered
export const UNREGISTERED_FALLBACK_RATE: ProviderRateConfig = {
  provider: "unregistered",
  modelOrAction: "unknown",
  unitType: "requests",
  pricePerUnitUsd: 0.005, // Default conservative estimate ($0.005 per execution)
  displayName: "Unregistered Future Service (Fallback Rate)",
};

export const USD_TO_INR_RATE = parseFloat(process.env.USD_TO_INR_RATE ?? "86.5");

/** Formats an amount of rupees for display. Paise matter at these unit sizes. */
export function inr(amountInr: number): string {
  if (amountInr === 0) return "₹0";
  if (amountInr < 0.01) return `₹${amountInr.toFixed(5)}`;
  if (amountInr < 1) return `₹${amountInr.toFixed(3)}`;
  if (amountInr < 100) return `₹${amountInr.toFixed(2)}`;
  // Indian digit grouping (lakh/crore), not thousands.
  return `₹${amountInr.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

/** Converts a USD list price to rupees at the configured rate. */
export function toInr(amountUsd: number): number {
  return amountUsd * USD_TO_INR_RATE;
}

export class PricingCatalogManager {
  private rates: Map<string, ProviderRateConfig> = new Map();

  constructor() {
    // Load default rates
    for (const rate of DEFAULT_RATES) {
      const key = this.makeKey(rate.provider, rate.modelOrAction);
      this.rates.set(key, rate);
    }
  }

  private makeKey(provider: string, modelOrAction: string): string {
    return `${provider.toLowerCase()}:${modelOrAction.toLowerCase()}`;
  }

  /**
   * Dynamically register or update a provider rate (supports future services on-the-fly)
   */
  public registerRate(rate: ProviderRateConfig): void {
    const key = this.makeKey(rate.provider, rate.modelOrAction);
    this.rates.set(key, rate);
    logger.info({ key, rate }, "Registered provider pricing rate");
  }

  /**
   * Lookup rate for a given provider + model/action. Returns null if unregistered.
   */
  public getRate(provider: string, modelOrAction: string, at: Date = new Date()): ProviderRateConfig | null {
    const key = this.makeKey(provider, modelOrAction);
    const rate = this.rates.get(key);
    if (!rate) return null;
    // A promotion that has ended bills at list price. The end date is inclusive.
    if (rate.validUntil && rate.listPricePerUnitUsd !== undefined
        && at.getTime() >= Date.parse(`${rate.validUntil}T00:00:00Z`) + 24 * 60 * 60 * 1000) {
      return { ...rate, pricePerUnitUsd: rate.listPricePerUnitUsd, validUntil: undefined };
    }
    return rate;
  }

  /**
   * Calculate cost in USD and INR for a usage quantity.
   */
  public calculateCost(
    provider: string,
    modelOrAction: string,
    quantity: number
  ): { costUsd: number; costInr: number; isUnregistered: boolean; rateUsed: ProviderRateConfig } {
    const rate = this.getRate(provider, modelOrAction);
    if (rate) {
      const costUsd = Math.max(0, quantity * rate.pricePerUnitUsd);
      return {
        costUsd,
        costInr: costUsd * USD_TO_INR_RATE,
        isUnregistered: false,
        rateUsed: rate,
      };
    }

    // Unregistered provider fallback: log warning and use safe default estimate
    logger.warn(
      { provider, modelOrAction, quantity },
      "Unregistered provider usage detected! Using fallback rate."
    );

    const fallback = this.tokenFallbackRate(modelOrAction) ?? UNREGISTERED_FALLBACK_RATE;
    const costUsd = Math.max(0, quantity * fallback.pricePerUnitUsd);
    return {
      costUsd,
      costInr: costUsd * USD_TO_INR_RATE,
      isUnregistered: true,
      rateUsed: fallback,
    };
  }

  /**
   * Token usage is logged as "<model>:input" / "<model>:output", so its quantity
   * is a token count. Charging that at the per-request fallback booked every
   * token at $0.005 — one unknown model's 1.7k-token answer came to ~₹760 and
   * tripped the daily cap. Price it at the dearest known rate for that direction
   * instead: still conservative, but the right order of magnitude.
   */
  private tokenFallbackRate(modelOrAction: string): ProviderRateConfig | null {
    const direction = modelOrAction.toLowerCase().match(/:(input|output)$/)?.[1];
    if (!direction) return null;
    const unitType = direction === "input" ? "input_tokens" : "output_tokens";

    let dearest = 0;
    for (const rate of this.rates.values()) {
      if (rate.unitType === unitType) dearest = Math.max(dearest, rate.pricePerUnitUsd);
    }
    if (dearest === 0) return null;

    return {
      provider: "unregistered",
      modelOrAction: `unknown:${direction}`,
      unitType,
      pricePerUnitUsd: dearest,
      displayName: `Unregistered Model (Fallback ${direction} token rate)`,
    };
  }

  /**
   * Export all currently active rates
   */
  public getAllRates(): ProviderRateConfig[] {
    return Array.from(this.rates.values());
  }
}

export const pricingCatalog = new PricingCatalogManager();
