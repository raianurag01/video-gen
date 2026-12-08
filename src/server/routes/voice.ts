import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { DraftsDB } from "../../pipeline/db";
import { trimTrailingSilence } from "../../services/audioMaster";
import { polishNarrationClip } from "../../services/narrationPolish";
import { spend, ESTIMATE } from "../../core/budgetGuard";
import { getElevenLabsClient } from "../../core/elevenlabs";
import { mapWithConcurrency } from "../../core/concurrency";
import { FFMPEG } from "../../core/ffmpeg";
import { buildVoiceSettings, applyEmphasisMarkup } from "../../core/ttsProsody";
import { needsNarration } from "../../pipeline/deliverySpec";
import { lengthRuleFailure } from "../../agents/scriptCritic/validators";
import { alignSceneTimings, pacedSpans } from "../../pipeline/timingAligner";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";
import { logger } from "../../core/logger";

interface RouteDependencies {
  draftsDb: DraftsDB;
  outputBase: string;
  voicePath: string;
  mock: boolean;
  voiceName?: string;
}

const PUBLIC_DIR = path.resolve(__dirname, "../../../public");
const VOICE_UPLOAD_DIR = path.resolve(__dirname, "../../../uploads/voices");
const ELEVENLABS_MAX_CONCURRENCY = 3;

if (!fs.existsSync(VOICE_UPLOAD_DIR)) fs.mkdirSync(VOICE_UPLOAD_DIR, { recursive: true });

const voiceUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, VOICE_UPLOAD_DIR),
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname)}`),
  }),
});

function realEnv(name: string): string | undefined {
  const v = process.env[name]?.trim();
  if (!v || /^your_.*_here$/.test(v)) return undefined;
  return v;
}

function buildVocalFxFilter(vocalFx?: string): string | null {
  switch (vocalFx) {
    case "robot":  return "asetrate=44100*1.15,atempo=1/1.15,aecho=0.8:0.8:10:0.3";
    case "deep":   return "asetrate=44100*0.82,atempo=1/0.82";
    case "helium": return "asetrate=44100*1.3,atempo=1/1.3";
    default:       return null;
  }
}

// A scene's audio.pauseAfter was, until now, only used to *estimate* video duration — never to
// actually shape the synthesized audio, which was concatenated back-to-back with no inserted gap.
// This builds the ffmpeg input list (real scene clips interleaved with silent lavfi segments) and
// filter graph so pauses are real, variable-length silence in the final track, not a WPM fiction.
export interface ConcatSegment { path?: string; silenceSec?: number }

// The pauses follow pacedSpans, the same rule alignSceneTimings writes the timestamps with, so
// the silence in the track and the cut points in the script agree. Only the order of segments
// matters here, so speech durations are not needed.
export function buildPacedConcatSegments(
  scenePaths: string[],
  scenes: { audio: { pauseAfter: number } }[]
): ConcatSegment[] {
  const { segments } = pacedSpans(scenePaths.map(() => 0), scenes.map((s) => s?.audio?.pauseAfter ?? 0));
  return segments.map((s) => (s.kind === "speech" ? { path: scenePaths[s.index] } : { silenceSec: s.seconds }));
}

function concatSegmentsWithFfmpeg(segments: ConcatSegment[], outPath: string, extraAudioFilter: string | null): void {
  const inputArgs: string[] = [];
  for (const seg of segments) {
    if (seg.path) {
      inputArgs.push("-i", seg.path);
    } else {
      inputArgs.push("-f", "lavfi", "-i", `anullsrc=channel_layout=mono:sample_rate=44100:duration=${seg.silenceSec!.toFixed(2)}`);
    }
  }
  const chain = segments.map((_, i) => `[${i}:a]`).join("");
  let filterComplex = `${chain}concat=n=${segments.length}:v=0:a=1[cat]`;
  let outLabel = "[cat]";
  if (extraAudioFilter) {
    filterComplex += `;[cat]${extraAudioFilter}[fx]`;
    outLabel = "[fx]";
  }
  spawnSync(FFMPEG, ["-y", ...inputArgs, "-filter_complex", filterComplex, "-map", outLabel, "-c:a", "libmp3lame", "-b:a", "128k", outPath], { stdio: "pipe" });
}

/**
 * A voice failure in words the person reading it can act on.
 *
 * The provider's own message is usually the most useful thing available, but
 * two cases are worth translating because the fix is not obvious from the raw
 * text — and one of them cost a full testing session.
 */
export function describeVoiceError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const body = JSON.stringify((err as { body?: unknown })?.body ?? "");
  const all = `${raw} ${body}`;

  if (/cloned voices are not available|instant voice cloning|paid_plan_required|can_not_use_instant_voice_cloning/i.test(all)) {
    return (
      "ElevenLabs plan limit: Instant Voice Cloning requires a paid ElevenLabs tier. " +
      "Please select an energetic stock voice from the dropdown below (e.g. Charlie or Liam), or upgrade your ElevenLabs subscription."
    );
  }
  if (/quota|credit|insufficient/i.test(all)) {
    return "ElevenLabs quota exhausted for this billing period.";
  }
  if (/401|unauthor/i.test(all)) {
    return `ElevenLabs rejected the request: ${raw}`;
  }
  return raw;
}

export function createVoiceRoutes(deps: RouteDependencies): Router {
  const router = Router();

  function toOutputUrl(absPath: string | null | undefined): string | null {
    if (!absPath) return null;
    const rel = path.relative(deps.outputBase, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return "/output/" + rel.replace(/\\/g, "/");
  }

  // POST /api/jobs/generate-voice
  router.post("/jobs/generate-voice", validate(Bodies.generateVoice), (req: Request, res: Response, next: NextFunction) => {
    try {
      logger.info({ draftId: req.body?.draftId, variantId: req.body?.variantId }, "Voiceover requested");

      const { draftId, variantId, voiceId: requestedVoiceId, force, vocalFx } = req.body as {
        draftId?: string;
        variantId?: string;
        voiceId?: string;
        force?: boolean;
        vocalFx?: string;
      };
      if (!draftId || !variantId) {
        res.status(400).json({ error: "draftId and variantId are required" });
        return;
      }

      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      const variant = draft.variants[variantId];
      if (!variant) {
        res.status(400).json({ error: `no variant '${variantId}' in draft` });
        return;
      }

      // A silent delivery has no narration to synthesise — the script it was
      // written from has no spoken lines in it. Report the draft as voice-ready
      // rather than erroring: the caller's next step (render) is legitimately
      // unblocked, and charging ElevenLabs for a track nothing will play is the
      // actual failure to prevent here.
      if (!needsNarration(draft.visualConfig.deliveryPreset)) {
        deps.draftsDb.updateDraft(draftId, { audioStatus: "ready", audioPath: null, activeVariantId: variantId });
        res.json({
          success: true,
          skipped: true,
          reason: "this draft's delivery target has no narration",
          audioStatus: "ready",
          audioPath: null,
        });
        return;
      }

      // Never voice a script that fails the length rule. Checked live, so a
      // revision that fixes (or breaks) the length is judged as it now stands.
      const styleType = draft.visualConfig.styleType;
      const platform = draft.visualConfig.platform;
      const tooLong = lengthRuleFailure(variant, styleType, platform);
      if (tooLong) {
        const passing = Object.keys(draft.variants).filter((id) => !lengthRuleFailure(draft.variants[id], styleType, platform));
        res.status(409).json({
          error: passing.length
            ? `Variant '${variantId}' fails the length rule; voice ${passing.map((id) => `'${id}'`).join(" or ")} instead. ${tooLong}`
            : `No variant passes the length rule, so there is nothing to voice. Revise or regenerate the script. ${tooLong}`,
        });
        return;
      }

      if (!force && draft.audioStatus === "ready" && draft.audioPath && fs.existsSync(draft.audioPath)) {
        res.json({ success: true, cached: true, audioStatus: "ready", audioPath: toOutputUrl(draft.audioPath) });
        return;
      }

      const voiceId = requestedVoiceId || draft.voiceId;
      if (!voiceId) {
        res.status(400).json({
          error: "voiceId is required",
          detail: "Upload a cloned voice sample or select a stock voice before generating a voiceover.",
        });
        return;
      }

      if (!deps.mock && process.env.ELEVENLABS_API_KEY !== "mock_mode") {
        const emptyScene = variant.scenes.find((s) => !s.audio.text?.trim());
        if (emptyScene) {
          res.status(400).json({ error: `scene '${emptyScene.sceneId}' has no audio text to synthesize` });
          return;
        }
      }

      // Voicing a variant is the user's selection signal — persist it so render,
      // style and patch all operate on the SAME script this audio was made from.
      if (!deps.draftsDb.claimAudioJob(draftId, { audioPath: null, voiceId, activeVariantId: variantId })) {
        res.status(409).json({ error: "a voice job is already in flight for this draft" });
        return;
      }

      const outputDir = path.resolve(deps.outputBase, draftId);
      const audioPath = path.join(outputDir, "voiceover.mp3");

      const vocalFxFilter = buildVocalFxFilter(vocalFx);

      void (async () => {
        try {
          if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

          if (deps.mock || process.env.ELEVENLABS_API_KEY === "mock_mode") {
            const sceneDir = path.join(outputDir, "voiceover_scenes");
            if (!fs.existsSync(sceneDir)) fs.mkdirSync(sceneDir, { recursive: true });

            const scenePaths = variant.scenes.map((scene, idx) => {
              const nextScene = variant.scenes[idx + 1];
              const dur = Math.max(1, Math.round(
                (nextScene ? nextScene.visual.timestamp : variant.meta.totalSeconds) - scene.visual.timestamp
              ));
              const scenePath = path.join(sceneDir, `scene_${idx}_${scene.sceneId}.mp3`);
              {
                const sineArgs = ["-y", "-f", "lavfi", "-i", `sine=frequency=440:duration=${dur}`];
                if (vocalFxFilter) sineArgs.push("-af", vocalFxFilter);
                sineArgs.push("-q:a", "9", "-acodec", "libmp3lame", scenePath);
                spawnSync(FFMPEG, sineArgs, { stdio: "pipe" });
              }
              return scenePath;
            });

            concatSegmentsWithFfmpeg(buildPacedConcatSegments(scenePaths, variant.scenes), audioPath, vocalFxFilter);
          } else {
            const sceneDir = path.join(outputDir, "voiceover_scenes");
            if (!fs.existsSync(sceneDir)) fs.mkdirSync(sceneDir, { recursive: true });

            const scenePaths = await mapWithConcurrency(
              variant.scenes,
              ELEVENLABS_MAX_CONCURRENCY,
              async (scene, idx) => {
                const scenePath = path.join(sceneDir, `scene_${idx}_${scene.sceneId}.mp3`);

                const hostAVoice = realEnv("ELEVENLABS_VOICE_A");
                const hostBVoice = realEnv("ELEVENLABS_VOICE_B");
                let sceneVoiceId = voiceId;
                if (scene.speakerId === "host_A" && hostAVoice) {
                  sceneVoiceId = hostAVoice;
                } else if (scene.speakerId === "host_B" && hostBVoice) {
                  sceneVoiceId = hostBVoice;
                }

                logger.info(`[VOICEOVER TRACE] 2. scene ${scene.sceneId}: calling ElevenLabs textToSpeech.convertWithTimestamps`);
                const isEdgeScene = idx === 0 || idx === variant.scenes.length - 1;
                const sceneTtsText = applyEmphasisMarkup(scene.audio.text, scene.audio.emphasis);
                const result = await spend("tts.scene", draftId, ESTIMATE.tts(sceneTtsText.length), () =>
                  getElevenLabsClient().textToSpeech.convertWithTimestamps(
                  sceneVoiceId,
                  {
                    text: sceneTtsText,
                    modelId: "eleven_multilingual_v2",
                    outputFormat: "mp3_44100_128",
                    voiceSettings: buildVoiceSettings(variant.framework, scene.speakerId, isEdgeScene),
                  },
                  { timeoutInSeconds: 25 }
                ), () => ({
                  agentName: "voice", provider: "elevenlabs", action: "tts_convert",
                  modelOrAction: "tts", unitsUsed: sceneTtsText.length, unitType: "characters",
                }));

                fs.writeFileSync(scenePath, Buffer.from(result.audioBase64, "base64"));

                if (result.alignment) {
                  const timestampPath = scenePath.replace(/\.mp3$/, ".timestamps.json");
                  fs.writeFileSync(timestampPath, JSON.stringify({
                    characters: result.alignment.characters,
                    character_start_times_seconds: result.alignment.characterStartTimesSeconds,
                    character_end_times_seconds: result.alignment.characterEndTimesSeconds,
                  }));
                }

                await trimTrailingSilence(scenePath);

                // Broadcast polish, applied HERE — on the per-scene file — because
                // this is the file the renderer reads. The feature this replaces
                // filtered only the concatenated preview track, so it changed what
                // you heard in the dashboard and nothing about the finished video.
                await polishNarrationClip(scenePath, { speakerId: scene.speakerId });

                logger.info(`[VOICEOVER TRACE] 4. scene ${scene.sceneId}: wrote ${scenePath}`);
                return scenePath;
              }
            );

            concatSegmentsWithFfmpeg(buildPacedConcatSegments(scenePaths, variant.scenes), audioPath, vocalFxFilter);

            // Post-TTS timing recompute: scene timestamps/meta.totalSeconds were only ever a WPM
            // estimate until now — replace them with the real, just-measured audio duration so
            // render cut points match what's actually in voiceover_scenes/, not a guess.
            const aligned = alignSceneTimings(variant, scenePaths);
            const latestDraft = deps.draftsDb.getDraft(draftId);
            if (latestDraft) {
              deps.draftsDb.updateDraft(draftId, {
                variants: {
                  ...latestDraft.variants,
                  [variantId]: { ...variant, scenes: aligned.scenes, meta: aligned.meta },
                },
              });
            }
          }

          deps.draftsDb.updateDraft(draftId, { audioStatus: "ready", audioPath });
        } catch (err) {
          logger.error({ err, draftId }, "ElevenLabs TTS failed");
          // Keep the reason. Discarding it and resetting to "idle" is what made
          // a plan-permission error look like a network timeout.
          deps.draftsDb.updateDraft(draftId, {
            audioStatus: "failed",
            audioPath: null,
            audioError: describeVoiceError(err),
          });
        }
      })();

      logger.info({ draftId }, "Voiceover started");
      res.status(202).json({ success: true, message: "Voice generation initiated", audioStatus: "generating" });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/jobs/audio-status/:draftId
  router.get("/jobs/audio-status/:draftId", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft   = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      res.json({
        audioStatus: draft.audioStatus ?? "idle",
        audioPath: toOutputUrl(draft.audioPath),
        audioError: draft.audioError ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/upload-voice
  router.post(
    "/jobs/upload-voice",
    voiceUpload.single("file"),
    async (req: Request, res: Response, next: NextFunction) => {
      const file = req.file;
      try {
        if (!file) {
          res.status(400).json({ error: "file is required" });
          return;
        }

        const ext = path.extname(file.originalname).toLowerCase();
        if (![".mp3", ".wav", ".m4a"].includes(ext)) {
          res.status(400).json({ error: "unsupported file type — use .mp3, .wav, or .m4a" });
          return;
        }

        const { draftId, name } = req.body as { draftId?: string; name?: string };
        if (draftId && !deps.draftsDb.getDraft(draftId)) {
          res.status(404).json({ error: "draft not found" });
          return;
        }

        let clonePath = file.path;
        if (ext !== ".mp3") {
          clonePath = `${file.path}.normalized.mp3`;
          spawnSync(FFMPEG, ["-y", "-i", file.path, "-codec:a", "libmp3lame", "-b:a", "192k", clonePath], { stdio: "pipe" });
        }

        const cloneStream = fs.createReadStream(clonePath);
        try {
          const cloned = await getElevenLabsClient().voices.ivc.create(
            {
              name: name || `Custom-User-Voice-${Date.now()}`,
              files: [{ data: cloneStream, filename: "voice.mp3", contentType: "audio/mpeg" }],
            },
            { timeoutInSeconds: 25 }
          );

          if (draftId) {
            deps.draftsDb.updateDraft(draftId, { voiceId: cloned.voiceId, customVoiceId: cloned.voiceId });
          }

          res.json({ success: true, voiceId: cloned.voiceId });
        } catch (cloneErr) {
          cloneStream.destroy();
          throw cloneErr;
        } finally {
          if (clonePath !== file.path) fs.unlink(clonePath, () => {});
        }
      } catch (err) {
        logger.error({ err }, "ElevenLabs voice cloning failed");
        res.status(500).json({
          error: "Voice cloning failed",
          detail: describeVoiceError(err),
        });
      } finally {
        if (file) fs.unlink(file.path, () => {});
      }
    }
  );

  return router;
}
