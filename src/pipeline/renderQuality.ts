// What a finished render is actually like, beyond whether its file is valid:
// a caption that did not fit, a score that failed or sits at the wrong level.
// A degraded render is flagged, never blocked (owner decision, 2026-10-23):
// export goes ahead, and every flag is written into the pack and shown.

import type { DestinationSpec } from "./destinationSpec";

export type Edge = "top" | "bottom" | "left" | "right";

/** The subtitle box as rendered, in canvas pixels. */
export interface CaptionBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Where the layout validator found the caption past its envelope. */
export interface LayoutBreach {
  edge: Edge;
  overflowPx: number;
}

export interface SceneLayoutReport {
  sceneId: number | string;
  canvas: { width: number; height: number };
  captionBox: CaptionBox | null;
  /** Font shrinks tried before recording. */
  shrinkAttempts: number;
  fontPx: number | null;
  /** True when the caption still did not fit after the last shrink. */
  degraded: boolean;
  breaches: LayoutBreach[];
  errors: string[];
}

export type MusicStatus = "ok" | "failed" | "out_of_band" | "off";

export interface MusicQuality {
  status: MusicStatus;
  /** Where the bed sits under the voice between lines, dB (see audioMaster). */
  bedBelowVoiceDb: number | null;
  detail?: string;
}

export interface RenderQuality {
  recordedAt: string;
  scenes: SceneLayoutReport[];
  music: MusicQuality | null;
}

/** The band a music bed should sit in under the voice, dB. */
export const BED_BAND_DB: [number, number] = [10, 20];

export interface QualityFlag {
  kind: "layout_degraded" | "caption_outside_safe_zone" | "music";
  sceneId?: number | string;
  edge?: Edge;
  overflowPx?: number;
  detail: string;
}

const round = (n: number) => Math.round(n);

/** Flags recorded at render time: captions that never fit, and the music outcome. */
export function renderFlags(q: RenderQuality | null | undefined): QualityFlag[] {
  if (!q) return [];
  const flags: QualityFlag[] = [];
  for (const s of q.scenes) {
    if (!s.degraded) continue;
    const worst = [...s.breaches].sort((a, b) => b.overflowPx - a.overflowPx)[0];
    flags.push({
      kind: "layout_degraded",
      sceneId: s.sceneId,
      ...(worst ? { edge: worst.edge, overflowPx: round(worst.overflowPx) } : {}),
      detail: `Scene ${s.sceneId}: the caption did not fit after ${s.shrinkAttempts} font shrink(s)` +
        (worst ? `; it overflows the ${worst.edge} edge by ${round(worst.overflowPx)} px.` : ".") +
        (s.errors.length ? ` (${s.errors.join("; ")})` : ""),
    });
  }
  const m = q.music;
  if (m && m.status !== "ok" && m.status !== "off") {
    flags.push({
      kind: "music",
      detail: m.status === "failed"
        ? `Music failed: ${m.detail ?? "no score was mixed in"}. The video has narration only.`
        : `Music is out of band: the bed sits ${m.bedBelowVoiceDb === null ? "an unmeasured level" : `${m.bedBelowVoiceDb} dB`} under the voice, ` +
          `not ${BED_BAND_DB[0]}-${BED_BAND_DB[1]} dB.${m.detail ? ` ${m.detail}` : ""}`,
    });
  }
  return flags;
}

/**
 * Each scene's final caption box against the destination's caption safe zone.
 * Compared as fractions of the canvas, so a render at another resolution is
 * judged the same way; overflow is reported in the destination's pixels.
 */
export function safeZoneFlags(scenes: SceneLayoutReport[], d: DestinationSpec): QualityFlag[] {
  const flags: QualityFlag[] = [];
  const z = d.captionSafeZone;
  for (const s of scenes) {
    const b = s.captionBox;
    if (!b || s.canvas.width <= 0 || s.canvas.height <= 0) continue;
    const fx = (px: number) => px / s.canvas.width;
    const fy = (px: number) => px / s.canvas.height;
    const over: Array<[Edge, number]> = [
      ["top", (z.top - fy(b.top)) * d.canvas.height],
      ["bottom", (fy(b.bottom) - (1 - z.bottom)) * d.canvas.height],
      ["left", (z.left - fx(b.left)) * d.canvas.width],
      ["right", (fx(b.right) - (1 - z.right)) * d.canvas.width],
    ];
    for (const [edge, px] of over) {
      if (px < 1) continue;
      flags.push({
        kind: "caption_outside_safe_zone",
        sceneId: s.sceneId,
        edge,
        overflowPx: round(px),
        detail: `Scene ${s.sceneId}: the caption reaches ${round(px)} px into ${d.label}'s ${edge} UI zone, where the app's own controls cover it.`,
      });
    }
  }
  return flags;
}

/** QUALITY.md for an export pack. */
export function renderQualityMarkdown(d: DestinationSpec, flags: QualityFlag[], recorded = true, now: Date = new Date()): string {
  const out = [
    `# Quality flags`,
    ``,
    `Destination: ${d.label}`,
    `Written: ${now.toISOString().slice(0, 10)}`,
    ``,
  ];
  if (!recorded) {
    out.push(`This render has no quality record (it predates quality checks). Render it again to check it.`);
  } else if (flags.length === 0) {
    out.push(`No quality problems were recorded for this render.`);
  } else {
    out.push(`This file passed its technical checks for ${d.label}, but the render has these problems. Review them before uploading.`, ``);
    for (const f of flags) out.push(`- [ ] ${f.detail}`);
  }
  return out.join("\n") + "\n";
}
