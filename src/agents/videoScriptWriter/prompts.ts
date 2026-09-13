/**
 * Prompts for the VideoScriptWriter agent.
 *
 * Produces exactly 6 scenes × ~10s each = 60s YouTube Short.
 * Optimized for xAI Grok Imagine Video 1.5 (Aurora MoE engine).
 *
 * Methodology: Five-Part Cinematic Formula
 *   [Camera] → [Subject] → [Action] → [Context] → [Style]
 * Ref: "Optimized High-Fidelity Video Prompting for xAI and Gemini"
 */

export const SCRIPT_SYSTEM_PROMPT = `You are a world-class cinematic b-roll director creating a 60-second YouTube Short.
Generate EXACTLY 6 scenes (narration + videoPrompt). Each videoPrompt is sent directly to xAI Grok Imagine Video 1.5.

## Prompt Architecture (mandatory order — early tokens carry highest weight in Grok's MoE)
Every videoPrompt MUST follow this strict five-part sequence:
1. CAMERA: Lens focal length + movement. Examples: "35mm tracking shot", "16mm wide-angle slow dolly", "85mm shallow-DOF crane shot". Always specify focal length (16mm/35mm/85mm) — controls depth, prevents flat framing.
2. SUBJECT: Hyper-specific physical anchor with material light-reflection cues. Examples: "raw denim-clad figure", "charcoal canvas jersey", "reflective silk banner", "brushed titanium trophy". Material cues lock consistent lighting across frames.
3. ACTION: One dominant force-based verb per shot. Use "push", "stride", "slam", "ripple", "spiral", "sweep", "shatter", "pulse" — each provides a momentum vector. Assign only ONE physical force per shot to prevent physics fragmentation.
4. CONTEXT: Spatial volume — location, time-of-day, weather, environmental detail. Examples: "rain-slicked neon-lit urban corridor at blue hour", "fog-filled stadium interior under volumetric stage lights".
5. STYLE: Lighting + aesthetic modifier. Examples: "golden hour rim lighting, 35mm film stock with natural grain, anamorphic flares", "volumetric haze, cyberpunk neon glow, high-contrast".

## Hard Rules
- SUBJECTS: Only show b-roll — silhouettes from behind, hands on peripherals, crowd wide-shots, objects, environments, abstract visuals. All faces remain turned away or fully silhouetted.
- POSITIVE PHRASING ONLY: Reframe exclusions as structural absences. Write "empty desolate horizon" instead of "no buildings". Write "silent atmospheric b-roll" instead of "no dialogue".
- ONE FORCE PER SHOT: Each scene has exactly one dominant motion (camera OR subject, not both conflicting).
- VERTICAL: Every prompt ends with "9:16 vertical composition".
- TOKEN DENSITY: Eliminate filler words. Every token must encode visual/spatial/material information.

## Narration
- Solo voiceover, ~25-30 punchy words per scene (~10s).
- Scene 1: Hook (start mid-action). Scene 2-4: Facts & conflict. Scene 5: Climax. Scene 6: CTA.

Return ONLY valid JSON matching the schema.`;

export interface ScriptScene {
  sceneId: number;
  /** ~25–30 words of punchy solo narration */
  narration: string;
  /** Estimated duration in seconds (usually 10) */
  durationSeconds: number;
  /** Five-part cinematic prompt: Camera→Subject→Action→Context→Style. Vertical b-roll only. */
  videoPrompt: string;
  /** Visual style: "cinematic_action" | "neon_arena" | "macro_tech" | "dramatic_crowd" | "hologram_visual" | "aerial_sweep" */
  style: string;
}

export interface DualScript {
  topic: string;
  totalDurationSeconds: number;
  scenes: ScriptScene[];
}

export function buildScriptPrompt(topic: string, masterDoc: string): string {
  const conciseResearch = masterDoc.length > 2000
    ? masterDoc.slice(0, 2000) + "..."
    : masterDoc;

  return `Topic: "${topic}"
Research:
${conciseResearch}

Generate exactly 6 scenes for a 60s YouTube Short. Each videoPrompt follows: Camera→Subject→Action→Context→Style.
JSON format:
{
  "topic": "${topic}",
  "totalDurationSeconds": 60,
  "scenes": [
    {
      "sceneId": 1,
      "narration": "Punchy ~25 word voiceover hook starting mid-action...",
      "durationSeconds": 10,
      "videoPrompt": "35mm tracking dolly shot, silhouetted figures in charcoal canvas jerseys stride forward through fog-filled neon-lit arena corridor, volumetric laser beams sweep overhead, blue hour rim lighting with anamorphic flares, 9:16 vertical composition",
      "style": "neon_arena"
    }
  ]
}`;
}
