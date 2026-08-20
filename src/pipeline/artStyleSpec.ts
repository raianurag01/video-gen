// Selectable whiteboard illustration art styles. Each maps to BOTH an
// image-generation prompt modifier (so the AI draws in that style) AND the
// matching SVG stroke-render settings the whiteboard stage uses when it
// re-draws the vectorized art — so the generated look and the animated
// stroke weight stay consistent. Registry pattern mirrors platformSpec.ts.

export type WhiteboardArtStyle = "bold_marker" | "fine_pen" | "kids_book";

export interface ArtStyleSpec {
  id: WhiteboardArtStyle;
  label: string;
  // Replaces the default marker-look sentence inside the image prompt.
  promptModifier: string;
  // Matching stroke render for whiteboard.html's `.wb-draw svg path` rule.
  strokeWidth: number;
  strokeColor: string;
  strokeLinejoin: "round" | "miter" | "bevel";
}

export const ART_STYLE_SPECS: Record<WhiteboardArtStyle, ArtStyleSpec> = {
  bold_marker: {
    id: "bold_marker",
    label: "Bold Marker",
    // Matches the previous single hardcoded look, so this stays the default and
    // existing drafts render identically.
    promptModifier:
      "Thick clean bold black marker outlines only, chunky confident strokes, bold minimalist doodle illustration",
    strokeWidth: 4,
    strokeColor: "#16324f",
    strokeLinejoin: "round",
  },
  fine_pen: {
    id: "fine_pen",
    label: "Fine Pen",
    promptModifier:
      "Fine delicate black ballpoint-pen line art, thin precise even strokes, light detailed sketch, elegant minimal linework",
    strokeWidth: 2.4,
    strokeColor: "#1a1a2e",
    strokeLinejoin: "round",
  },
  kids_book: {
    id: "kids_book",
    label: "Kids' Book",
    promptModifier:
      "Playful children's picture-book style, slightly wobbly friendly hand-drawn crayon/marker outlines, rounded chunky shapes, warm and simple",
    strokeWidth: 5.5,
    strokeColor: "#2b2b2b",
    strokeLinejoin: "round",
  },
};

const VALID_ART_STYLES = Object.keys(ART_STYLE_SPECS) as WhiteboardArtStyle[];

// Unknown/legacy/missing → bold_marker (the historical single look).
export function resolveArtStyle(v: unknown): WhiteboardArtStyle {
  return VALID_ART_STYLES.includes(v as WhiteboardArtStyle) ? (v as WhiteboardArtStyle) : "bold_marker";
}

export function getArtStyleSpec(v?: unknown): ArtStyleSpec {
  return ART_STYLE_SPECS[resolveArtStyle(v)];
}
