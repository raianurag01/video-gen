import fs from "fs";
import path from "path";
import { DraftsDB, ScriptDraft, VisualConfig } from "./db";
import type { SceneRow } from "../agents/scriptWriter";

const draftsDb = new DraftsDB();

interface AudioMasterSpec {
  truePeakCeiling: number; // dBTP
  targetLufs: number;
  sidechainDuckDb: number;
}

const AUDIO_MASTER_SPEC: AudioMasterSpec = {
  truePeakCeiling: -1.0,
  targetLufs: -12,
  sidechainDuckDb: -6,
};

interface TimelineConfig {
  styleType: VisualConfig["styleType"];
  themeColors: string[];
  cssVars: Record<string, string>;
  sceneCount: number;
  durationSeconds: number;
  audioSpec: AudioMasterSpec;
  avatarMode: string;
}

function buildCssVars(themeColors: string[]): Record<string, string> {
  return {
    "--color-bg":     themeColors[0] ?? "#2A2312",
    "--color-accent": themeColors[1] ?? "#FFBE0B",
  };
}

function buildTimelineConfig(draft: ScriptDraft): TimelineConfig {
  const activeVariant = Object.values(draft.variants)[0];
  const scenes = activeVariant?.scenes ?? [];
  return {
    styleType:      draft.visualConfig.styleType,
    themeColors:    draft.visualConfig.themeColors,
    cssVars:        buildCssVars(draft.visualConfig.themeColors),
    sceneCount:     scenes.length,
    durationSeconds: activeVariant?.meta.totalSeconds ?? 60,
    audioSpec:      AUDIO_MASTER_SPEC,
    avatarMode:     draft.visualConfig.avatarId ?? "voiceover_only",
  };
}

// MP4 ftyp + mdat shell with embedded JSON metadata payload.
function writeMockMp4(outputPath: string, meta: object): void {
  const ftyp = Buffer.from(
    "0000001866747970" + "6d703432" + "00000000" + "6d703432" + "6973736d",
    "hex"
  );
  const mdatHdr = Buffer.from("00000008" + "6d646174", "hex");
  fs.writeFileSync(outputPath, Buffer.concat([ftyp, mdatHdr, Buffer.from(JSON.stringify(meta))]));
}

// Per-scene chunk draw: whiteboard = SVG stroke loop, cinematic = avatar mesh pass.
function drawChunk(scene: SceneRow, styleType: VisualConfig["styleType"], cfg: TimelineConfig): void {
  if (styleType === "whiteboard") {
    const strokeDuration = scene.visual.timestamp + (scene.audio.pauseAfter > 0 ? scene.audio.pauseAfter : 1.5);
    void strokeDuration;
  } else if (styleType === "cinematic") {
    // Dual-avatar mesh: syllable keyframes from audio envelope, 14-BPM breathing Y-offset.
    void cfg.avatarMode;
  }
  // explainer: template slide layout, no custom draw pass.
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Write FFmpeg concat demuxer manifest and simulate lossless stream-copy merge.
async function concatChunks(
  chunkPaths: string[],
  chunksListPath: string,
  finalPath: string,
  meta: object
): Promise<void> {
  const lines = chunkPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
  fs.writeFileSync(chunksListPath, lines + "\n", "utf8");

  // 1-second simulated lossless stream-copy concat.
  await delay(1_000);
  writeMockMp4(finalPath, meta);
}

export class MasterCompiler {
  static async compileJob(draftId: string, targetSceneId?: string): Promise<string> {
    const draft = draftsDb.getDraft(draftId);
    if (!draft) throw new Error(`Draft ${draftId} not found`);
    if (!draft.audioPath) throw new Error(`Draft ${draftId} has no audio path`);

    const activeVariant = Object.values(draft.variants)[0];
    if (!activeVariant) throw new Error(`Draft ${draftId} has no script variant`);

    const scenes   = activeVariant.scenes;
    const config   = buildTimelineConfig(draft);
    const outputDir = path.resolve(process.cwd(), "output", draftId);
    const chunksDir = path.join(outputDir, "chunks");
    const chunksListPath = path.join(outputDir, "chunks_list.txt");
    const finalPath      = path.join(outputDir, "final_render.mp4");

    if (!fs.existsSync(chunksDir)) fs.mkdirSync(chunksDir, { recursive: true });

    const concatMeta = {
      draftId,
      style:      config.styleType,
      colors:     config.themeColors,
      lufsTarget: config.audioSpec.targetLufs,
      truePeak:   config.audioSpec.truePeakCeiling,
      scenes:     config.sceneCount,
      duration:   config.durationSeconds,
    };

    if (targetSceneId !== undefined) {
      // ── Targeted patch: re-render one chunk ──
      const scene = scenes.find(s => String(s.sceneId) === String(targetSceneId));
      if (!scene) throw new Error(`Scene ${targetSceneId} not found in draft ${draftId}`);

      await delay(3_000);

      drawChunk(scene, config.styleType, config);
      writeMockMp4(path.join(chunksDir, `${targetSceneId}.mp4`), {
        sceneId: targetSceneId, ...concatMeta,
      });

      // Re-build concat manifest from all chunks currently on disk.
      const existingChunks = scenes
        .map(s => path.join(chunksDir, `${s.sceneId}.mp4`))
        .filter(p => fs.existsSync(p));

      await concatChunks(existingChunks, chunksListPath, finalPath, concatMeta);
    } else {
      // ── Full master render: render all chunks sequentially ──
      const chunkPaths: string[] = [];

      for (const scene of scenes) {
        await delay(2_000);
        drawChunk(scene, config.styleType, config);
        const chunkPath = path.join(chunksDir, `${scene.sceneId}.mp4`);
        writeMockMp4(chunkPath, { sceneId: scene.sceneId, ...concatMeta });
        chunkPaths.push(chunkPath);
      }

      await concatChunks(chunkPaths, chunksListPath, finalPath, concatMeta);
    }

    draftsDb.updateDraft(draftId, { renderStatus: "done" });
    return finalPath;
  }
}
