import { exec } from "child_process";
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
    scenes: Scene[] = []
  ): Promise<string> {
    const videoAbs  = path.resolve(silentVideoPath);
    const voiceAbs  = path.resolve(voicePath);
    const outAbs    = path.resolve(outputPath);
    const bgmAbs    = path.resolve(this.selectBgmTrack(style));
    const sfxAbs    = path.resolve(SFX_WHOOSH);

    // Compute cumulative start times (ms) for scenes with a zoom marker (index > 0)
    const sfxDelays: number[] = [];
    let cursor = 0;
    for (let i = 0; i < scenes.length; i++) {
      if (i > 0 && (scenes[i].actionMarker === "zoom_in" || scenes[i].actionMarker === "zoom_out")) {
        sfxDelays.push(Math.round(cursor * 1000));
      }
      cursor += scenes[i].durationEstimate;
    }

    const hasSfx = sfxDelays.length > 0;

    // inputs: 0=video 1=voice 2=bgm [3=sfx if needed]
    const inputs = [
      `"${videoAbs}"`,
      `"${voiceAbs}"`,
      `-stream_loop -1 -i "${bgmAbs}"`,
      ...(hasSfx ? [`-i "${sfxAbs}"`] : []),
    ];

    const filterParts: string[] = [
      "[1:a]asplit=2[voice][voicetrig]",
      "[2:a][voicetrig]sidechaincompress=threshold=0.03:ratio=4:attack=100:release=300[ducked]",
      "[ducked][voice]amix=inputs=2:weights=1 1.5[mixed]",
    ];

    let finalLabel = "mixed";

    if (hasSfx) {
      // Build one delayed+mixed sfx chain per transition timestamp
      const sfxInputIdx = 3;
      const delayedLabels: string[] = sfxDelays.map((ms, i) => {
        const label = `sfx${i}`;
        filterParts.push(
          `[${sfxInputIdx}:a]adelay=${ms}|${ms}[${label}]`
        );
        return `[${label}]`;
      });

      // amix the combined mix with all sfx tracks
      const allInputs = `[mixed]${delayedLabels.join("")}`;
      const totalInputs = 1 + delayedLabels.length;
      const weights = ["1", ...delayedLabels.map(() => "0.6")].join(" ");
      filterParts.push(
        `${allInputs}amix=inputs=${totalInputs}:weights=${weights}[final]`
      );
      finalLabel = "final";
    }

    const filterComplex = filterParts.join(";");

    const cmd = [
      "ffmpeg -y",
      `-i ${inputs[0]}`,
      `-i ${inputs[1]}`,
      inputs[2],
      ...(hasSfx ? [inputs[3]] : []),
      `-filter_complex "${filterComplex}"`,
      `-map 0:v`,
      `-map "[${finalLabel}]"`,
      `-shortest`,
      `-c:v copy`,
      `-c:a aac`,
      `"${outAbs}"`,
    ].join(" ");

    return new Promise((resolve, reject) => {
      exec(cmd, (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(`ffmpeg failed: ${stderr || error.message}`));
          return;
        }
        resolve(outAbs);
      });
    });
  }
}
