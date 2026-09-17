import fs from "fs";
import path from "path";
import { spawnFfmpeg, probeVideoStreamDuration } from "../core/ffmpeg";
import { logger } from "../core/logger";
import type { GeneratedVideoClip } from "../services/video/clipGenerator";
import type { AudioProducerResult } from "./audioProducer";
import { generateBgmTrack } from "../services/bgmService";

export interface VideoStitcherResult {
  finalVideoPath: string;
  durationSeconds: number;
}

export class VideoStitcher {
  /**
   * Stitches multiple video clips to match their audio segment timings,
   * normalizes resolution to 1080x1920 (9:16), stretches/smooths duration without
   * awkward loops, and mixes narration with dynamic background music.
   */
  async stitch(
    clips: GeneratedVideoClip[],
    audio: AudioProducerResult,
    outputDir: string
  ): Promise<VideoStitcherResult> {
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    const finalVideoPath = path.join(outputDir, "final_video.mp4");
    logger.info({ clipCount: clips.length, finalVideoPath }, "VideoStitcher: preparing to stitch clips with narration & BGM");

    // Sort clips by sceneId
    const sortedClips = [...clips].sort((a, b) => a.sceneId - b.sceneId);

    // Prepare normalized clips matching exact audio durations smoothly
    const normalizedClipPaths: string[] = [];

    for (let i = 0; i < sortedClips.length; i++) {
      const clip = sortedClips[i];
      const seg = audio.segments.find((s) => s.sceneId === clip.sceneId);
      const targetDuration = seg?.durationSeconds ?? clip.durationSeconds ?? 10;
      const normalizedPath = path.join(outputDir, `norm_scene_${clip.sceneId}.mp4`);

      // Probe real video clip duration to avoid jumpy repeating loops
      const actualDuration = probeVideoStreamDuration(clip.filePath) || 8;
      logger.info(
        { sceneId: clip.sceneId, targetDuration, actualDuration },
        "VideoStitcher: normalizing scene clip timing"
      );

      try {
        // If target audio is longer than the video clip, slow down / stretch the video smoothly
        // instead of looping the beginning
        let vfFilter = "";
        if (targetDuration > actualDuration && actualDuration > 0.5) {
          const stretchFactor = targetDuration / actualDuration;
          vfFilter = `scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,setpts=${stretchFactor.toFixed(4)}*PTS,fps=30`;
        } else {
          vfFilter = `scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30`;
        }

        await spawnFfmpeg([
          "-y",
          "-i", clip.filePath,
          "-t", targetDuration.toFixed(3),
          "-vf", vfFilter,
          "-c:v", "libx264",
          "-preset", "fast",
          "-pix_fmt", "yuv420p",
          "-an",
          normalizedPath,
        ]);
        normalizedClipPaths.push(normalizedPath);
      } catch (err) {
        logger.warn({ err, sceneId: clip.sceneId }, "Normalization with stretching failed, trying fallback");
        try {
          await spawnFfmpeg([
            "-y",
            "-i", clip.filePath,
            "-t", targetDuration.toFixed(3),
            "-vf", "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30",
            "-c:v", "libx264",
            "-preset", "fast",
            "-pix_fmt", "yuv420p",
            "-an",
            normalizedPath,
          ]);
          normalizedClipPaths.push(normalizedPath);
        } catch {
          normalizedClipPaths.push(clip.filePath);
        }
      }
    }

    // Create concat list file
    const concatListFile = path.join(outputDir, "video_concat_list.txt");
    const concatContent = normalizedClipPaths
      .map((p) => `file '${p.replace(/\\/g, "/")}'`)
      .join("\n");
    fs.writeFileSync(concatListFile, concatContent, "utf-8");

    // Generate Background Music (BGM) track for the full video duration
    const bgmPath = path.join(outputDir, "bgm.mp3");
    try {
      await generateBgmTrack(audio.totalDurationSeconds, bgmPath, "epic_pulse");
      logger.info({ bgmPath }, "Background music generated");
    } catch (bgmErr) {
      logger.warn({ bgmErr }, "Failed to generate BGM, continuing without BGM");
    }

    // Concatenate video clips and mix narration audio with background music
    logger.info({ finalVideoPath }, "VideoStitcher: merging video streams with voiceover and BGM");

    const hasBgm = fs.existsSync(bgmPath) && fs.statSync(bgmPath).size > 0;

    if (hasBgm) {
      // Mix voiceover (100%) and BGM (16% volume) with smooth audio mixing
      await spawnFfmpeg([
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", concatListFile,
        "-i", audio.audioPath,
        "-i", bgmPath,
        "-filter_complex",
        "[1:a]volume=1.0[voice];[2:a]volume=0.16,afade=t=out:st=" +
          (audio.totalDurationSeconds - 2).toFixed(2) +
          ":d=2[music];[voice][music]amix=inputs=2:duration=first:dropout_transition=2[aout]",
        "-map", "0:v",
        "-map", "[aout]",
        "-c:v", "libx264",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        finalVideoPath,
      ]);
    } else {
      await spawnFfmpeg([
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", concatListFile,
        "-i", audio.audioPath,
        "-c:v", "libx264",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        finalVideoPath,
      ]);
    }

    logger.info({ finalVideoPath }, "VideoStitcher: final video complete with audio & BGM");

    return {
      finalVideoPath,
      durationSeconds: audio.totalDurationSeconds,
    };
  }
}
