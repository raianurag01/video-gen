import fs from "fs";
import path from "path";
import { FFMPEG, spawnFfmpeg } from "../core/ffmpeg";
import { logger } from "../core/logger";

// Self-contained SFX layer: the effects are SYNTHESIZED with ffmpeg (a soft
// noise "whoosh" for transitions, a short low "impact" for zoom pushes) and
// cached to disk — no external asset files to source, no API cost. They're
// mixed into the final video's narration track at low gain (so they ride ON
// TOP of the music but never compete with the voice) at computed scene-boundary
// and zoom timestamps.


const SFX_DIR = path.resolve(__dirname, "../../assets/audio/sfx-generated");

export type SfxType = "whoosh" | "impact";

// ffmpeg lavfi recipes for each effect. Kept short and soft — these are
// accents, not events. Rebuilt only if the cached file is missing.
const SFX_RECIPES: Record<SfxType, string[]> = {
  // Pink-noise swell band-limited to a "shhhh" and faded both ends — reads as
  // a quick whoosh at a scene wipe/dissolve without a hard transient.
  whoosh: [
    "-f", "lavfi", "-i", "anoisesrc=d=0.45:c=pink:a=0.6",
    "-af", "highpass=f=350,lowpass=f=6000,afade=t=in:d=0.18,afade=t=out:st=0.22:d=0.23,volume=0.9",
  ],
  // Low sine thud with a fast decay — a subtle "push" under a zoom gesture.
  impact: [
    "-f", "lavfi", "-i", "sine=frequency=150:d=0.22",
    "-af", "afade=t=out:st=0.02:d=0.2,volume=0.8",
  ],
};



// Returns the absolute path to a cached SFX wav, synthesizing it once if
// missing. Returns null on failure so callers skip that effect gracefully.
async function ensureSfx(type: SfxType, signal?: AbortSignal): Promise<string | null> {
  const outPath = path.join(SFX_DIR, `${type}.wav`);
  if (fs.existsSync(outPath)) return outPath;
  try {
    if (!fs.existsSync(SFX_DIR)) fs.mkdirSync(SFX_DIR, { recursive: true });
    await spawnFfmpeg(["-y", ...SFX_RECIPES[type], "-c:a", "pcm_s16le", outPath], signal);
    return fs.existsSync(outPath) ? outPath : null;
  } catch {
    return null;
  }
}

export interface SfxEvent {
  atSeconds: number;
  type: SfxType;
}

// Overlays the given SFX events onto videoPath's existing audio (narration),
// at low gain, writing the result back to the same path. Non-fatal: any
// failure leaves the original video untouched (SFX are a nice-to-have, never
// worth failing a render over). No-op when there are no events.
export async function overlaySoundEffects(
  videoPath: string,
  events: SfxEvent[],
  signal?: AbortSignal
): Promise<void> {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved) || events.length === 0) return;

  // De-dup and cap: never stack more than one effect within 250ms, and cap
  // total events so a very long video can't build a pathological filter graph.
  const sorted = [...events].sort((a, b) => a.atSeconds - b.atSeconds);
  const spaced: SfxEvent[] = [];
  for (const e of sorted) {
    if (e.atSeconds < 0) continue;
    if (spaced.length && e.atSeconds - spaced[spaced.length - 1].atSeconds < 0.25) continue;
    spaced.push(e);
    if (spaced.length >= 40) break;
  }
  if (!spaced.length) return;

  try {
    // Resolve (synthesize/cache) each distinct effect this graph needs.
    const needed = Array.from(new Set(spaced.map((e) => e.type)));
    const sfxPath: Partial<Record<SfxType, string>> = {};
    for (const t of needed) {
      const p = await ensureSfx(t, signal);
      if (p) sfxPath[t] = p;
    }
    const usable = spaced.filter((e) => sfxPath[e.type]);
    if (!usable.length) return;

    // Build inputs: [0]=video, then one input per usable event.
    const inputs: string[] = ["-i", resolved];
    for (const e of usable) inputs.push("-i", sfxPath[e.type]!);

    // Each SFX input: delay to its timestamp, drop gain, stereo-format.
    // SFX_GAIN keeps effects well under the narration — accents, not events.
    const SFX_GAIN = 0.28;
    const parts: string[] = [];
    const mixLabels: string[] = ["[0:a]"];
    usable.forEach((e, i) => {
      const inIdx = i + 1;
      const delayMs = Math.round(e.atSeconds * 1000);
      parts.push(`[${inIdx}:a]adelay=${delayMs}|${delayMs},volume=${SFX_GAIN},aformat=channel_layouts=stereo[s${i}]`);
      mixLabels.push(`[s${i}]`);
    });
    // amix with duration=first so the video length is preserved; boost back up
    // since amix attenuates by input count.
    parts.push(`${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0,volume=${mixLabels.length}[aout]`);

    const tmpOut = resolved.replace(/\.mp4$/i, `_sfx_${Date.now()}.mp4`);
    await spawnFfmpeg([
      "-y", ...inputs,
      "-filter_complex", parts.join(";"),
      "-map", "0:v", "-map", "[aout]",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
      tmpOut,
    ], signal);

    if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 1024) {
      fs.renameSync(tmpOut, resolved);
    } else {
      try { fs.unlinkSync(tmpOut); } catch { /* nothing to clean up */ }
    }
  } catch (err) {
    logger.warn({ error: (err as Error).message }, "SFX overlay failed (non-fatal)");
  }
}

// Derives SFX events from an ordered scene list + their durations. A whoosh
// lands just before a scene boundary that was scripted as an attention-grabbing
// transition (dissolve/wipe/smash_cut/ping — never a plain cut); a soft impact
// lands at the start of a scene flagged with a zoom actionMarker.
export function computeSfxEvents(
  scenes: Array<{ transitionIn?: string; actionMarker?: string }>,
  durations: number[]
): SfxEvent[] {
  const events: SfxEvent[] = [];
  let cum = 0;
  for (let i = 0; i < scenes.length; i++) {
    const boundary = cum; // start time of scene i
    const t = scenes[i].transitionIn;
    if (i > 0 && (t === "dissolve" || t === "wipe" || t === "smash_cut" || t === "ping")) {
      events.push({ atSeconds: Math.max(0, boundary - 0.12), type: "whoosh" });
    }
    if (scenes[i].actionMarker === "zoom_in" || scenes[i].actionMarker === "zoom_out") {
      events.push({ atSeconds: boundary + 0.05, type: "impact" });
    }
    cum += durations[i] ?? 0;
  }
  return events;
}
