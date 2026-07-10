export interface LayoutValidationResult {
  success: boolean;
  errors: string[];
}

export async function validateVideoLayout(page: any): Promise<LayoutValidationResult> {
  const errors: string[] = [];

  const result = await page.evaluate(() => {
    const issues: string[] = [];
    const W = 1080, H = 1920;
    const H_MARGIN_TOP = 96, H_MARGIN_BOTTOM = 96; // safe area insets
    const MAX_SUBTITLE_WIDTH = 972; // 90% of 1080

    // ── Bounding box check: #subtitle-wrap ──────────────────────────
    const subtitleWrap = document.getElementById("subtitle-wrap");
    if (!subtitleWrap) {
      issues.push("BoundingBox: #subtitle-wrap not found in DOM");
    } else {
      const r = subtitleWrap.getBoundingClientRect();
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
    }

    // ── Truncation check: .word spans ───────────────────────────────
    // Sub-pixel line-height rounding routinely makes scrollHeight 1px taller
    // than clientHeight even when nothing is actually clipped — tolerate a
    // couple px of slop so only genuine overflow is flagged.
    const CLIP_TOLERANCE_PX = 2;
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
    const subtitleText = document.getElementById("subtitle-text");
    if (subtitleText) {
      if (subtitleText.scrollHeight > subtitleText.clientHeight + CLIP_TOLERANCE_PX) {
        issues.push(
          `Truncation: #subtitle-text overflows vertically (scrollHeight ${subtitleText.scrollHeight}px > clientHeight ${subtitleText.clientHeight}px)`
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

    return issues;
  });

  errors.push(...result);
  return { success: errors.length === 0, errors };
}
