import fs from "fs";
import path from "path";
import { spawnFfmpeg } from "../core/ffmpeg";
import { logger } from "../core/logger";

export type BgmMood = "epic_pulse" | "ambient_tech" | "suspense_cinematic";

/**
 * Procedurally generates or retrieves a high-quality cinematic background music bed
 * tailored to the exact duration of the video.
 * Uses 0 LLM tokens and 0 API cost.
 */
export async function generateBgmTrack(
  durationSeconds: number,
  outputPath: string,
  mood: BgmMood = "epic_pulse"
): Promise<string> {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const dur = Math.max(5, Math.ceil(durationSeconds));
  logger.info({ dur, mood, outputPath }, "Generating background music track");

  // Rich procedural synthesis formulas for different moods
  let filterExpr = "";

  if (mood === "ambient_tech") {
    // Cyberpunk tech arpeggio + sub-bass drone
    filterExpr =
      "aevalsrc=sin(2*PI*55*t)*0.10 + sin(2*PI*110*t)*0.06 + sin(2*PI*(220+55*mod(floor(t*4)\\,4))*t)*0.05*gte(mod(t\\,0.25)\\,0.15):s=44100:d=" +
      dur;
  } else if (mood === "suspense_cinematic") {
    // Deep cinematic bass riser & slow harmonic drone
    filterExpr =
      "aevalsrc=sin(2*PI*(45+t*0.5)*t)*0.14 + sin(2*PI*90*t)*0.08 + sin(2*PI*180*t)*0.04*sin(2*PI*0.2*t):s=44100:d=" +
      dur;
  } else {
    // Epic cinematic pulse beat bed
    filterExpr =
      "aevalsrc=sin(2*PI*65*t)*0.13*gte(mod(t\\,0.5)\\,0.32) + sin(2*PI*130*t)*0.07 + sin(2*PI*260*t)*0.04*sin(2*PI*0.5*t):s=44100:d=" +
      dur;
  }

  await spawnFfmpeg([
    "-y",
    "-f", "lavfi",
    "-i", filterExpr,
    "-af", "lowpass=f=2500,afade=t=in:ss=0:d=1.5,afade=t=out:st=" + (dur - 2) + ":d=2",
    "-c:a", "libmp3lame",
    "-b:a", "192k",
    outputPath,
  ]);

  return outputPath;
}
