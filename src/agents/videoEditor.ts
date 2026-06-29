import { spawn } from "child_process";
import * as path from "path";

const BGM_MAP: Record<string, string> = {
  "Minimalist Tech Review": "./assets/audio/bgm/tech_lofi.mp3",
  "High-Energy Shorts Style": "./assets/audio/bgm/shorts_punchy.mp3",
  "Documentary Essay": "./assets/audio/bgm/doc_cinematic.mp3",
};

const SFX_WHOOSH = "./assets/audio/sfx/whoosh.mp3";

interface Scene {
  sceneId: number;
  durationEstimate: number;
  actionMarker: "zoom_in" | "zoom_out" | "none";
}

function spawnFfmpeg(args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
    const proc = spawn(ffmpeg, args, { stdio: "pipe", signal });

    const stderr: Buffer[] = [];
    proc.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    proc.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ABORT_ERR") {
        reject(new Error("ffmpeg aborted"));
      } else {
        reject(new Error(`ffmpeg error: ${err.message}`));
      }
    });

    proc.on("close", (code) => {
      if (code === 0 || code === null) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(stderr).toString().slice(-300)}`));
      }
    });
  });
}

export class VideoEditorAgent {
  selectBgmTrack(style: string): string {
    const track = BGM_MAP[style];
    if (!track) throw new Error(`Unknown style: "${style}"`);
    return track;
  }

  async mixLocalAudio(
    silentVideoPath: string,
    voicePath: string,
    style: string,
    outputPath: string,
    scenes: Scene[] = [],
    signal?: AbortSignal
  ): Promise<string> {
    const videoAbs = path.resolve(silentVideoPath);
    const voiceAbs = path.resolve(voicePath);
    const outAbs   = path.resolve(outputPath);
    const bgmAbs   = path.resolve(this.selectBgmTrack(style));
    const sfxAbs   = path.resolve(SFX_WHOOSH);

    const sfxDelays: number[] = [];
    let cursor = 0;
    for (let i = 0; i < scenes.length; i++) {
      if (i > 0 && (scenes[i].actionMarker === "zoom_in" || scenes[i].actionMarker === "zoom_out")) {
        sfxDelays.push(Math.round(cursor * 1000));
      }
      cursor += scenes[i].durationEstimate;
    }

    const hasSfx = sfxDelays.length > 0;

    const filterParts: string[] = [
      "[1:a]asplit=2[voice][voicetrig]",
      "[2:a][voicetrig]sidechaincompress=threshold=0.03:ratio=4:attack=100:release=300[ducked]",
      "[ducked][voice]amix=inputs=2:weights=1 1.5[mixed]",
    ];

    let finalLabel = "mixed";

    if (hasSfx) {
      const delayedLabels: string[] = sfxDelays.map((ms, i) => {
        const label = `sfx${i}`;
        filterParts.push(`[3:a]adelay=${ms}|${ms}[${label}]`);
        return `[${label}]`;
      });
      const allInputs  = `[mixed]${delayedLabels.join("")}`;
      const totalInputs = 1 + delayedLabels.length;
      const weights    = ["1", ...delayedLabels.map(() => "0.6")].join(" ");
      filterParts.push(`${allInputs}amix=inputs=${totalInputs}:weights=${weights}[final]`);
      finalLabel = "final";
    }

    const filterComplex = filterParts.join(";");

    const args = [
      "-y",
      "-i", videoAbs,
      "-i", voiceAbs,
      "-stream_loop", "-1", "-i", bgmAbs,
      ...(hasSfx ? ["-i", sfxAbs] : []),
      "-filter_complex", filterComplex,
      "-map", "0:v",
      "-map", `[${finalLabel}]`,
      "-shortest",
      "-c:v", "copy",
      "-c:a", "aac",
      outAbs,
    ];

    await spawnFfmpeg(args, signal);
    return outAbs;
  }
}
