import { pricingCatalog, toInr, inr, USD_TO_INR_RATE } from "./pricingCatalog";

// ─────────────────────────────────────────────────────────────────────────────
// Cost modelling, in rupees.
//
// Every provider bills in USD, so rates are STORED in USD and converted once at
// the edge. Everything that reaches a human is in INR — a per-token price in
// dollars is unreadable at this scale, and mixing currencies in a comparison is
// how you talk yourself into the wrong provider.
//
// The unit that actually matters is not "price per million tokens". It is
// "rupees per finished video", because that is the number that decides whether
// this is a business or a hobby. Everything here builds toward that.
// ─────────────────────────────────────────────────────────────────────────────

export interface LineItem {
  label: string;
  provider: string;
  modelOrAction: string;
  quantity: number;
  unit: string;
  costInr: number;
}

export interface CostBreakdown {
  items: LineItem[];
  totalInr: number;
  /** Rate used, so a stale conversion is visible rather than assumed. */
  usdToInr: number;
}

function line(
  label: string,
  provider: string,
  modelOrAction: string,
  quantity: number,
  unit: string
): LineItem {
  const { costInr } = pricingCatalog.calculateCost(provider, modelOrAction, quantity);
  return { label, provider, modelOrAction, quantity, unit, costInr };
}

export function total(items: LineItem[]): CostBreakdown {
  return {
    items,
    totalInr: items.reduce((s, i) => s + i.costInr, 0),
    usdToInr: USD_TO_INR_RATE,
  };
}

/** Renders a breakdown as an aligned table for a terminal or a log. */
export function formatBreakdown(b: CostBreakdown): string {
  const rows = b.items.map((i) => ({
    label: i.label,
    qty: `${i.quantity.toLocaleString("en-IN")} ${i.unit}`,
    cost: inr(i.costInr),
  }));
  const wLabel = Math.max(12, ...rows.map((r) => r.label.length));
  const wQty = Math.max(8, ...rows.map((r) => r.qty.length));
  const lines = rows.map(
    (r) => `  ${r.label.padEnd(wLabel)}  ${r.qty.padStart(wQty)}  ${r.cost.padStart(12)}`
  );
  lines.push(`  ${"".padEnd(wLabel)}  ${"".padStart(wQty)}  ${"-".repeat(12)}`);
  lines.push(`  ${"TOTAL".padEnd(wLabel)}  ${"".padStart(wQty)}  ${inr(b.totalInr).padStart(12)}`);
  return lines.join("\n");
}

// ── Video cost profiles ─────────────────────────────────────────────────────

export interface VideoProfile {
  /** Finished video length. */
  durationSeconds: number;
  /** Narration characters — roughly 5.5 per word including spaces. */
  narrationChars: number;
  /** Gemini/Grok tokens consumed by research, scripting and style agents. */
  llmInputTokens: number;
  llmOutputTokens: number;
  /** Scenes wanting generated b-roll, and how long each clip runs. */
  generatedBrollClips: number;
  brollSecondsEach: number;
  /** Source footage transcribed, in seconds. */
  transcribeSeconds: number;
}

/** A 60-second dual-host short — the shape this pipeline actually produces. */
export const TYPICAL_SHORT: VideoProfile = {
  durationSeconds: 60,
  narrationChars: 900,        // ~150 words at 60s
  llmInputTokens: 60_000,     // researcher + 3 script variants + style director
  llmOutputTokens: 12_000,
  generatedBrollClips: 8,
  brollSecondsEach: 5,
  transcribeSeconds: 0,
};

/** A 10-minute long-form explainer: ~1,500 words, 12-24 scenes, one still each. */
export const TYPICAL_LONG: VideoProfile = {
  durationSeconds: 600,
  narrationChars: 9_000,      // ~1,500 words at 150 wpm
  llmInputTokens: 150_000,    // longer source, longer script, more style passes
  llmOutputTokens: 30_000,
  generatedBrollClips: 20,
  brollSecondsEach: 5,
  transcribeSeconds: 0,
};

export interface StackChoice {
  tts: "elevenlabs" | "xai";
  llm: "gemini-flash" | "grok-4.3" | "grok-4.6";
  broll: "none" | "xai-video" | "xai-video-1.5";
  images: "none" | "firefly" | "xai-image" | "gemini-image";
  stt: "none" | "xai";
}

export const CURRENT_STACK: StackChoice = {
  tts: "elevenlabs",
  llm: "gemini-flash",
  broll: "none",
  images: "firefly",
  stt: "none",
};

/**
 * Costs one finished video under a given provider mix.
 *
 * Note what is NOT modelled: local ffmpeg and Playwright time. That is your own
 * electricity and wall-clock, not a bill, but it is not free — a render that
 * takes 90 seconds of CPU has a real cost that simply does not appear on any
 * invoice.
 */
export function estimateVideoCost(profile: VideoProfile, stack: StackChoice): CostBreakdown {
  const items: LineItem[] = [];

  // ── Narration
  if (profile.narrationChars > 0) {
    items.push(
      stack.tts === "elevenlabs"
        ? line("Narration (ElevenLabs)", "elevenlabs", "tts", profile.narrationChars, "chars")
        : line("Narration (xAI TTS)", "xai", "tts", profile.narrationChars, "chars")
    );
  }

  // ── Agents
  const llmMap: Record<StackChoice["llm"], [string, string, string]> = {
    "gemini-flash": ["gemini", "gemini-3.6-flash:input", "gemini-3.6-flash:output"],
    "grok-4.3": ["xai", "grok-4.3:input", "grok-4.3:output"],
    "grok-4.6": ["xai", "grok-4.6:input", "grok-4.6:output"],
  };
  const [llmProvider, inKey, outKey] = llmMap[stack.llm];
  items.push(line(`Agents in (${stack.llm})`, llmProvider, inKey, profile.llmInputTokens, "tok"));
  items.push(line(`Agents out (${stack.llm})`, llmProvider, outKey, profile.llmOutputTokens, "tok"));

  // ── B-roll
  if (stack.broll !== "none" && profile.generatedBrollClips > 0) {
    const seconds = profile.generatedBrollClips * profile.brollSecondsEach;
    const model = stack.broll === "xai-video-1.5" ? "grok-imagine-video-1.5" : "grok-imagine-video";
    items.push(line(`B-roll (${model})`, "xai", model, seconds, "sec"));
  }

  // ── Stills
  if (stack.images !== "none" && profile.generatedBrollClips > 0) {
    const imgMap: Record<string, [string, string]> = {
      firefly: ["firefly", "image_gen"],
      "xai-image": ["xai", "grok-imagine-image"],
      "gemini-image": ["gemini", "gemini-2.5-flash-image"],
    };
    const [p, m] = imgMap[stack.images];
    items.push(line(`Stills (${stack.images})`, p, m, profile.generatedBrollClips, "img"));
  }

  // ── Transcription
  if (stack.stt === "xai" && profile.transcribeSeconds > 0) {
    items.push(line("Transcription (xAI)", "xai", "stt", profile.transcribeSeconds, "sec"));
  }

  return total(items);
}

export interface StackComparison {
  label: string;
  breakdown: CostBreakdown;
  perVideoInr: number;
  perHundredVideosInr: number;
  perMonthInr: number;
}

/** Scales a per-video cost to the numbers a decision is actually made on. */
export function compareStacks(
  profile: VideoProfile,
  stacks: Array<{ label: string; stack: StackChoice }>,
  videosPerMonth = 30
): StackComparison[] {
  return stacks.map(({ label, stack }) => {
    const breakdown = estimateVideoCost(profile, stack);
    return {
      label,
      breakdown,
      perVideoInr: breakdown.totalInr,
      perHundredVideosInr: breakdown.totalInr * 100,
      perMonthInr: breakdown.totalInr * videosPerMonth,
    };
  });
}

/** Unit price of one provider action, for a like-for-like comparison. */
export function unitPriceInr(provider: string, modelOrAction: string, quantity = 1): number {
  return pricingCatalog.calculateCost(provider, modelOrAction, quantity).costInr;
}

export { inr, toInr, USD_TO_INR_RATE };
