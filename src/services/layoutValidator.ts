import type { CaptionBox, LayoutBreach } from "../pipeline/renderQuality";

export interface LayoutValidationResult {
  success: boolean;
  errors: string[];
  /** The visible subtitle box, canvas pixels; null when there is none. */
  captionBox?: CaptionBox | null;
  /** Each edge the box passed the envelope by, and how far. */
  breaches?: LayoutBreach[];
}

// canvasWidth/canvasHeight MUST be the viewport the page is actually laid out
// in — every margin below is a fraction of the real canvas, so passing the
// wrong size silently turns each platform safe-zone check into nonsense.
export async function validateVideoLayout(
  page: any,
  canvasWidth = 1080,
  canvasHeight = 1920
): Promise<LayoutValidationResult> {
  const errors: string[] = [];

  const result = await page.evaluate(([W, H]: [number, number]) => {
    const issues: string[] = [];
    const breaches: Array<{ edge: "top" | "bottom" | "left" | "right"; overflowPx: number }> = [];
    let box: { left: number; top: number; right: number; bottom: number } | null = null;
    // Recalibrated to the most conservative envelope across TikTok (blocked
    // bottom 20%/right 10%/top 10%, safe center 15-75%), Instagram Reels
    // (blocked bottom 25%/right 12%/top 8%, safe center 15-70%), and YouTube
    // Shorts (blocked bottom 18%/right 8%/top 12%, safe center 18-80%) native
    // UI overlays (caption bar, follow/like/share rail, progress bar). Using
    // the intersection of all three "optimal safe zone" bands — top>=18%,
    // bottom<=70% — so one render clears every platform's own chrome at once,
    // not just a generic inset.
    const H_MARGIN_TOP = Math.round(H * 0.18);    // 346px — worst case: Shorts (safe starts at 18%)
    const H_MARGIN_BOTTOM = Math.round(H * 0.30); // 576px — worst case: Reels (safe ends at 70%)
    const RIGHT_MARGIN = Math.round(W * 0.12);    // 130px — worst case: Reels' right-side icon rail
    const MAX_SUBTITLE_WIDTH = W - 54 - RIGHT_MARGIN; // matches the stages' left inset (54px) + the new right margin

    // ── Bounding box check: #subtitle-wrap ──────────────────────────
    const subtitleWrap = document.getElementById("subtitle-wrap");
    // A hidden wrap (no narration on this segment — e.g. imported footage with
    // graphics only) reports an all-zero rect, whose top of 0 would trip the
    // top-margin check. An element that is not on screen cannot breach a safe
    // zone, so it is skipped rather than measured.
    const wrapVisible =
      !!subtitleWrap &&
      getComputedStyle(subtitleWrap).display !== "none" &&
      subtitleWrap.getBoundingClientRect().height > 0;

    if (!subtitleWrap) {
      issues.push("BoundingBox: #subtitle-wrap not found in DOM");
    } else if (wrapVisible) {
      const r = subtitleWrap.getBoundingClientRect();
      box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      if (r.width > MAX_SUBTITLE_WIDTH) breaches.push({ edge: "right", overflowPx: r.width - MAX_SUBTITLE_WIDTH });
      if (r.top < H_MARGIN_TOP) breaches.push({ edge: "top", overflowPx: H_MARGIN_TOP - r.top });
      if (r.bottom > H - H_MARGIN_BOTTOM) breaches.push({ edge: "bottom", overflowPx: r.bottom - (H - H_MARGIN_BOTTOM) });
      if (r.width > MAX_SUBTITLE_WIDTH) {
        issues.push(
          `BoundingBox: #subtitle-wrap width ${r.width.toFixed(1)}px exceeds ${MAX_SUBTITLE_WIDTH}px`
        );
      }
      if (r.top < H_MARGIN_TOP) {
        issues.push(
          `BoundingBox: #subtitle-wrap top ${r.top.toFixed(1)}px breaches top safety margin (${H_MARGIN_TOP}px)`
        );
      }
      if (r.bottom > H - H_MARGIN_BOTTOM) {
        issues.push(
          `BoundingBox: #subtitle-wrap bottom ${r.bottom.toFixed(1)}px breaches bottom safety margin (${H - H_MARGIN_BOTTOM}px)`
        );
      }
      if (r.right > W - RIGHT_MARGIN) {
        issues.push(
          `BoundingBox: #subtitle-wrap right ${r.right.toFixed(1)}px breaches right-side safety margin (${W - RIGHT_MARGIN}px) — platform engagement icon rail`
        );
      }
    }

    // ── Truncation check: .word spans ───────────────────────────────
    // Sub-pixel line-height rounding routinely makes scrollHeight 1px taller
    // than clientHeight even when nothing is actually clipped — tolerate a
    // couple px of slop so only genuine overflow is flagged.
    // Tolerance must scale with type size. A fixed 2px worked at 54px text, but
    // a font's natural line box runs proportionally taller than its content, so
    // at 108px the same healthy layout reports ~17px of "overflow" and triggers
    // a shrink that was never needed. Three of those in a row took a 108px
    // subtitle down to 60px on perfectly good text.
    const subtitleEl = document.getElementById("subtitle-text");
    const fontPx = subtitleEl ? parseFloat(getComputedStyle(subtitleEl).fontSize) || 54 : 54;
    const CLIP_TOLERANCE_PX = Math.max(2, fontPx * 0.25);
    const words = Array.from(document.querySelectorAll<HTMLElement>(".word"));
    for (const el of words) {
      if (
        el.scrollWidth > el.clientWidth + CLIP_TOLERANCE_PX ||
        el.scrollHeight > el.clientHeight + CLIP_TOLERANCE_PX
      ) {
        issues.push(
          `Truncation: word "${el.textContent?.trim()}" is clipped (scroll ${el.scrollWidth}×${el.scrollHeight} > client ${el.clientWidth}×${el.clientHeight})`
        );
      }
    }

    // ── Truncation check: subtitle container itself ──────────────────
    if (subtitleEl) {
      if (subtitleEl.scrollHeight > subtitleEl.clientHeight + CLIP_TOLERANCE_PX) {
        issues.push(
          `Truncation: #subtitle-text overflows vertically (scrollHeight ${subtitleEl.scrollHeight}px > clientHeight ${subtitleEl.clientHeight}px)`
        );
      }
    }

    // ── Collision check: #overlay-container vs #subtitle-wrap ────────
    const overlayEl = document.getElementById("overlay-container");
    if (overlayEl && subtitleWrap) {
      const oVis = overlayEl.classList.contains("overlay-visible");
      if (oVis) {
        const or = overlayEl.getBoundingClientRect();
        const sr = subtitleWrap.getBoundingClientRect();
        const overlaps =
          or.left < sr.right &&
          or.right > sr.left &&
          or.top < sr.bottom &&
          or.bottom > sr.top;
        if (overlaps) {
          issues.push(
            `Collision: #overlay-container [${or.top.toFixed(0)},${or.bottom.toFixed(0)}] overlaps #subtitle-wrap [${sr.top.toFixed(0)},${sr.bottom.toFixed(0)}]`
          );
        }
      }
    }

    // ── Collision check: motion graphics vs #subtitle-wrap ───────────
    // Effects are positioned independently of the subtitle, so nothing stops a
    // counter or quote card landing on top of the karaoke line. Both are the
    // loudest elements on screen; overlapping them is always a mistake.
    if (wrapVisible && subtitleWrap) {
      const sr = subtitleWrap.getBoundingClientRect();
      const fx = Array.from(document.querySelectorAll<HTMLElement>("#fx-layer .fx"));
      for (const el of fx) {
        // Only judge what is actually visible on this frame.
        if (parseFloat(getComputedStyle(el).opacity || "0") < 0.05) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        // A progress bar is a thin edge strip and is meant to sit anywhere.
        if (el.classList.contains("fx-progress")) continue;
        const overlaps = r.left < sr.right && r.right > sr.left && r.top < sr.bottom && r.bottom > sr.top;
        if (overlaps) {
          issues.push(
            `Collision: effect .${el.className.split(" ").filter((c) => c !== "fx")[0]} ` +
            `[${r.top.toFixed(0)},${r.bottom.toFixed(0)}] overlaps #subtitle-wrap ` +
            `[${sr.top.toFixed(0)},${sr.bottom.toFixed(0)}]`
          );
        }
      }
    }

    return { issues, box, breaches };
  }, [canvasWidth, canvasHeight]);

  errors.push(...result.issues);
  return { success: errors.length === 0, errors, captionBox: result.box, breaches: result.breaches };
}
