import fs from "fs";
import path from "path";
import crypto from "crypto";
import { GoogleGenAI } from "@google/genai";
import { spend, ESTIMATE } from "../core/budgetGuard";

// Constructed lazily (not at module import) so it reads GEMINI_API_KEY after
// dotenv has run — matches the pattern the other agents rely on.
let ai: GoogleGenAI | null = null;
function client(): GoogleGenAI {
  if (!ai) ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return ai;
}

// "nano banana" — the only image-gen model verified available on this key
// (imagen-3/4 return 404 for this project). Produces a PNG via generateContent
// with an inline-data image part.
const IMAGE_MODEL = "gemini-2.5-flash-image";
const CACHE_DIR = path.resolve(__dirname, "../../assets/illustration-cache");

// The consistent whiteboard look, appended to every scene prompt. Crucially:
// NO baked-in text/labels — the stage renders the caption itself, and a label
// drawn into the raster would double up with it (and turns to illegible
// squiggles once traced small). The no-text rule is stated at both the start
// AND the end, since trailing instructions tend to get the most weight but a
// model can still drift back to its default (image models default toward
// labeling diagram-like scenes — staircases, charts, maps — unless told
// repeatedly not to).
// The default stroke look (bold marker) — kept identical to the previous
// single hardcoded suffix so existing drafts render the same. Callers can
// override it per art-style (see artStyleSpec.ts).
const DEFAULT_STROKE_LOOK =
  "Thick clean bold black marker outlines only, chunky confident strokes, bold minimalist doodle illustration";

function buildStyleSuffix(strokeLook: string): string {
  return (
    "IMPORTANT: this image must contain ZERO text of any kind. " +
    `Simple hand-drawn whiteboard-explainer sketch. ${strokeLook}. ` +
    "No shading, no grey fills, no color — pure black lines on a plain solid white background. " +
    "The drawing FILLS THE FRAME edge-to-edge with only a thin margin — draw it LARGE, not small. " +
    "Depict the scene purely through drawn shapes and objects — never through labels, signs, or written words attached to parts of the drawing. " +
    "FINAL REMINDER: absolutely no text, no words, no letters, no numbers, no labels, no captions, no signage anywhere in the image — a purely visual line drawing only."
  );
}

// Generates a black-line whiteboard illustration for a scene, cached to disk by
// a hash of the full prompt (so identical prompts across drafts are drawn — and
// paid for — once). Returns the absolute PNG path, or null on any failure so
// callers can fall back to the icon path. `opts.extraGuidance` (optional) is a
// short string of learned lessons + consistency anchor appended after the style
// rules; `opts.strokeLook` (optional) swaps the marker-look sentence per the
// selected whiteboard art style.
export async function generateLineArt(
  sceneDescription: string,
  opts?: { extraGuidance?: string; strokeLook?: string; draftId?: string }
): Promise<string | null> {
  const styleSuffix = buildStyleSuffix(opts?.strokeLook ?? DEFAULT_STROKE_LOOK);
  const prompt = `${sceneDescription.trim()}. ${styleSuffix}${opts?.extraGuidance ? ` ${opts.extraGuidance}` : ""}`;
  const hash = crypto.createHash("sha1").update(prompt).digest("hex").slice(0, 16);
  const cacheFile = path.join(CACHE_DIR, `${hash}.png`);
  // Cache hit costs nothing, so it is checked BEFORE the budget gate. Refusing
  // a free file because a cap is reached would be gratuitous.
  if (fs.existsSync(cacheFile)) return cacheFile;

  try {
    // Whiteboard generates one illustration per card and this was the one image
    // path with no gate on it — it recorded the spend afterwards but nothing
    // could stop it.
    const res = await spend("image.lineArt", opts?.draftId, ESTIMATE.image(), () =>
      client().models.generateContent({ model: IMAGE_MODEL, contents: prompt }));
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    for (const p of parts) {
      const data = (p as { inlineData?: { data?: string } }).inlineData?.data;
      if (data) {
        if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(cacheFile, Buffer.from(data, "base64"));

        try {
          const { financialLedger } = require("../core/financialLedger");
          financialLedger.record({
            draftId: opts?.draftId,
            agentName: "styleDirector",
            provider: "gemini",
            action: "generate_line_art",
            modelOrAction: "gemini-2.5-flash-image",
            unitsUsed: 1,
            unitType: "images",
          });
        } catch {}

        return cacheFile;
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Photographic generation, for the photo-story path.
//
// generateLineArt above is deliberately a whiteboard doodle. A photo story
// needs the opposite: something that sits beside real stock photography without
// announcing itself, because the two are cut together in the same sequence.
//
// This is where the sensitivity gate sends every scene it will not let near
// stock — abstract business processes, and anything religious, medical, legal
// or political where a mis-tagged stock photo would be worse than none.
// ─────────────────────────────────────────────────────────────────────────────

const PHOTO_STYLE =
  "Photorealistic editorial photograph. Natural lighting, shallow depth of field, " +
  "realistic materials and textures, documentary framing. " +
  "Leave the centre of the frame uncluttered and keep the subject away from the edges, " +
  "because this image will be cropped and slowly zoomed. " +
  "No text, no words, no letters, no logos, no watermarks anywhere in the image.";

/**
 * A photographic image for one scene, cached by prompt hash.
 *
 * `aspect` steers composition rather than output size — the renderer fits and
 * pads whatever comes back — but asking for the wrong shape wastes most of the
 * frame, and a photo story cropping a landscape generation into a 9:16 frame
 * throws away two thirds of it.
 *
 * Returns null on any failure so the caller can fall back rather than fail the
 * whole render for one missing picture.
 */
export async function generateSceneImage(
  sceneDescription: string,
  opts?: { aspect?: "portrait" | "landscape" | "square"; extraGuidance?: string; draftId?: string }
): Promise<string | null> {
  return generateSceneImageInner(sceneDescription, opts);
}

async function generateSceneImageInner(
  sceneDescription: string,
  opts?: { aspect?: "portrait" | "landscape" | "square"; extraGuidance?: string; draftId?: string }
): Promise<string | null> {
  const shape =
    opts?.aspect === "landscape" ? "Wide landscape orientation, 16:9."
    : opts?.aspect === "square" ? "Square orientation, 1:1."
    : "Tall portrait orientation, 9:16.";
  const prompt = `${sceneDescription.trim()}. ${shape} ${PHOTO_STYLE}${
    opts?.extraGuidance ? ` ${opts.extraGuidance}` : ""
  }`;
  const hash = crypto.createHash("sha1").update(prompt).digest("hex").slice(0, 16);
  const cacheFile = path.join(CACHE_DIR, `photo_${hash}.png`);
  // Before the gate: see generateLineArt. The gate used to wrap this whole
  // function, so an exhausted budget refused images that were already on disk.
  if (fs.existsSync(cacheFile)) return cacheFile;

  try {
    const res = await spend("image.scene", opts?.draftId, ESTIMATE.image(), () =>
      client().models.generateContent({ model: IMAGE_MODEL, contents: prompt }));
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    for (const p of parts) {
      const data = (p as { inlineData?: { data?: string } }).inlineData?.data;
      if (!data) continue;
      if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(cacheFile, Buffer.from(data, "base64"));
      try {
        const { financialLedger } = require("../core/financialLedger");
        financialLedger.record({
          draftId: opts?.draftId,
          agentName: "imageGen",
          provider: "gemini",
          action: "generate_scene_photo",
          modelOrAction: IMAGE_MODEL,
          unitsUsed: 1,
          unitType: "images",
        });
      } catch {}
      return cacheFile;
    }
    return null;
  } catch {
    return null;
  }
}
