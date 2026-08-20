// ─────────────────────────────────────────────────────────────────────────────
// Vision token budgeting.
//
// Every frame sent to a multimodal model costs tokens, and the three major
// providers compute that cost by completely unrelated mechanisms: OpenAI tiles
// a normalised image, Gemini snaps to fixed tiles, Anthropic scales with raw
// pixel count. Sending a 1080x1920 render straight to a model when a 384px
// version answers the question equally well is pure waste.
//
// This module is the pre-flight calculator: what will this image cost, and what
// is the smallest size that still answers the question?
//
// NOTE ON ACCURACY: these formulas mirror each provider's published tiling
// logic, which changes. They are estimates for budgeting and for choosing a
// downscale target — not billing-grade numbers. When a provider exposes a real
// countTokens endpoint, prefer it.
// ─────────────────────────────────────────────────────────────────────────────

export type VisionProvider = "gemini" | "openai" | "anthropic";
export type VisionDetail = "low" | "high";

export interface ImageSize {
  width: number;
  height: number;
}

// ── Gemini ──────────────────────────────────────────────────────────────────
// An image with both dimensions <= 384px is one tile. Anything larger is split
// into 768x768 tiles. Every tile costs the same, so the entire optimisation is
// "get under 384 on both axes, or minimise tile count".
const GEMINI_SMALL_EDGE = 384;
const GEMINI_TILE = 768;
const GEMINI_TOKENS_PER_TILE = 258;

// ── OpenAI ──────────────────────────────────────────────────────────────────
// low detail is a flat fee regardless of resolution. high detail fits the image
// into 2048x2048, scales the shortest side to 768, then charges per 512x512
// tile plus a base fee.
const OPENAI_LOW_FLAT = 85;
const OPENAI_BASE = 85;
const OPENAI_TILE = 512;
const OPENAI_TOKENS_PER_TILE = 170;
const OPENAI_MAX_SQUARE = 2048;
const OPENAI_SHORT_SIDE = 768;

// ── Anthropic ───────────────────────────────────────────────────────────────
// Roughly proportional to pixel count, with a cap on the long edge above which
// the API downscales for you (so paying to upload more is wasted bandwidth).
const ANTHROPIC_PIXELS_PER_TOKEN = 750;
const ANTHROPIC_MAX_LONG_EDGE = 1568;

/** Estimated token cost of one image for a given provider. */
export function estimateImageTokens(
  size: ImageSize,
  provider: VisionProvider = "gemini",
  detail: VisionDetail = "high"
): number {
  const w = Math.max(1, Math.round(size.width));
  const h = Math.max(1, Math.round(size.height));

  switch (provider) {
    case "gemini": {
      if (w <= GEMINI_SMALL_EDGE && h <= GEMINI_SMALL_EDGE) return GEMINI_TOKENS_PER_TILE;
      const cols = Math.ceil(w / GEMINI_TILE);
      const rows = Math.ceil(h / GEMINI_TILE);
      return cols * rows * GEMINI_TOKENS_PER_TILE;
    }

    case "openai": {
      if (detail === "low") return OPENAI_LOW_FLAT;
      // Fit inside the max square, preserving aspect.
      let sw = w;
      let sh = h;
      const fit = Math.min(1, OPENAI_MAX_SQUARE / Math.max(sw, sh));
      sw = Math.round(sw * fit);
      sh = Math.round(sh * fit);
      // Then scale so the SHORTEST side is 768 (only ever downward here).
      const shortest = Math.min(sw, sh);
      if (shortest > OPENAI_SHORT_SIDE) {
        const k = OPENAI_SHORT_SIDE / shortest;
        sw = Math.round(sw * k);
        sh = Math.round(sh * k);
      }
      const tiles = Math.ceil(sw / OPENAI_TILE) * Math.ceil(sh / OPENAI_TILE);
      return OPENAI_BASE + tiles * OPENAI_TOKENS_PER_TILE;
    }

    case "anthropic": {
      // Beyond the cap the API downscales anyway, so cost stops rising.
      const longEdge = Math.max(w, h);
      const k = longEdge > ANTHROPIC_MAX_LONG_EDGE ? ANTHROPIC_MAX_LONG_EDGE / longEdge : 1;
      return Math.round((w * k) * (h * k) / ANTHROPIC_PIXELS_PER_TOKEN);
    }
  }
}

/**
 * The cheapest size that still lands in the provider's best pricing bracket,
 * preserving aspect ratio.
 *
 * For Gemini the target is 768, NOT 384 — and that distinction is easy to get
 * wrong. The docs highlight that images under 384px count as one small tile, so
 * the obvious move is to downscale to 384. But an image up to 768px on its long
 * edge ALSO resolves to a single 768px tile at the same 258 tokens. Targeting
 * 384 therefore discards three quarters of the pixels and saves nothing.
 * Always take the largest size that still fits one tile.
 */
export function optimalVisionSize(
  size: ImageSize,
  provider: VisionProvider = "gemini",
  detail: VisionDetail = "high"
): ImageSize {
  const { width: w, height: h } = size;
  const aspect = w / h;

  const scaleTo = (targetLong: number): ImageSize => {
    if (Math.max(w, h) <= targetLong) return { width: w, height: h };
    return w >= h
      ? { width: targetLong, height: Math.max(1, Math.round(targetLong / aspect)) }
      : { width: Math.max(1, Math.round(targetLong * aspect)), height: targetLong };
  };

  switch (provider) {
    case "gemini":
      // Largest long edge that still resolves to a single tile.
      return scaleTo(GEMINI_TILE);
    case "openai":
      // In low detail the size is irrelevant to price, so shrink hard.
      if (detail === "low") return scaleTo(512);
      // In high detail nothing above a 768 shortest side is billed extra.
      return w >= h
        ? { width: Math.round(OPENAI_SHORT_SIDE * aspect), height: OPENAI_SHORT_SIDE }
        : { width: OPENAI_SHORT_SIDE, height: Math.round(OPENAI_SHORT_SIDE / aspect) };
    case "anthropic":
      return scaleTo(ANTHROPIC_MAX_LONG_EDGE);
  }
}

export interface VisionSaving {
  original: ImageSize;
  optimised: ImageSize;
  originalTokens: number;
  optimisedTokens: number;
  savedTokens: number;
  savedPercent: number;
}

/** What downscaling before the call actually buys, for reporting and logs. */
export function visionSaving(
  size: ImageSize,
  provider: VisionProvider = "gemini",
  detail: VisionDetail = "high"
): VisionSaving {
  const optimised = optimalVisionSize(size, provider, detail);
  const originalTokens = estimateImageTokens(size, provider, detail);
  const optimisedTokens = estimateImageTokens(optimised, provider, detail);
  const savedTokens = Math.max(0, originalTokens - optimisedTokens);
  return {
    original: size,
    optimised,
    originalTokens,
    optimisedTokens,
    savedTokens,
    savedPercent: originalTokens > 0 ? Number(((savedTokens / originalTokens) * 100).toFixed(1)) : 0,
  };
}

/**
 * Budget for a batch of frames — the shape that actually matters for video,
 * where the question is never "what does one frame cost" but "how many frames
 * can I afford to look at".
 */
export function framesWithinBudget(
  size: ImageSize,
  tokenBudget: number,
  provider: VisionProvider = "gemini",
  detail: VisionDetail = "high"
): number {
  const per = estimateImageTokens(optimalVisionSize(size, provider, detail), provider, detail);
  return per > 0 ? Math.floor(tokenBudget / per) : 0;
}
