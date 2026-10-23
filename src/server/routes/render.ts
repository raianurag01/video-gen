import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import { DraftsDB, resolveActiveVariantKey, getActiveVariant, type ScriptDraft } from "../../pipeline/db";
import { StyleDirectorAgent } from "../../agents/styleDirector";
import { ScriptwriterAgent } from "../../agents/scriptWriter";
import { AssetMatcherAgent } from "../../agents/assetMatcher";
import { trimTrailingSilence } from "../../services/audioMaster";
import { polishNarrationClip } from "../../services/narrationPolish";
import { spend, ESTIMATE } from "../../core/budgetGuard";
import { assertPublishable, clearedByEdit, restoredByRecheck } from "../../pipeline/grounding";
import { DESTINATIONS, DESTINATION_IDS, isDestination } from "../../pipeline/destinationSpec";
import { renderFlags, safeZoneFlags, renderQualityMarkdown } from "../../pipeline/renderQuality";
import { renderDisclosureChecklist, type DisclosureDecision } from "../../pipeline/disclosure";
import { checkScriptsAgainstPack } from "../../pipeline/groundingCheck";
import {
  getStyleSpec,
  assertNarratorModeMatches,
  CanvasSize,
  QualityPreset,
} from "../../pipeline/styleSpec";
import { getElevenLabsClient } from "../../core/elevenlabs";
import { buildVoiceSettings, applyEmphasisMarkup } from "../../core/ttsProsody";
import { runUnderRenderLimit } from "../../core/renderConcurrency";
import { distillAndStore } from "../../pipeline/agentMemory";
import type { Timeline } from "../../pipeline/timeline";
import { EXPORT_PRESETS } from "../../pipeline/exportSpec";
import { exportMaster, exportForDestination } from "../../services/exporter";
import { validate } from "../middleware/validate";
import { Bodies, draftIdParam } from "../schemas";
import { logger } from "../../core/logger";
import { createRenderPipeline } from "../../services/renderPipeline";

interface RouteDependencies {
  draftsDb: DraftsDB;
  styleDirector: StyleDirectorAgent;
  scriptwriter: ScriptwriterAgent;
  assetMatcher: AssetMatcherAgent;
  outputBase: string;
  mock: boolean;
}

const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";

export function createRenderRoutes(deps: RouteDependencies): Router {
  const router = Router();
  router.param("draftId", draftIdParam);
  const { activeRenders, toOutputUrl, renderFromTimeline, renderRealVideoPatch } = createRenderPipeline(deps);

  // POST /api/jobs/render-video
  router.post("/jobs/render-video", validate(Bodies.renderVideo), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId, size, preset, remarks, music, musicBrief, musicGainDb } = req.body as {
        draftId?: string;
        size?: CanvasSize;
        preset?: QualityPreset;
        remarks?: string;
        music?: boolean;
        musicBrief?: string;
        musicGainDb?: number;
      };
      if (!draftId) {
        res.status(400).json({ error: "draftId is required" });
        return;
      }

      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      if (draft.renderStatus !== "ready_to_render") {
        res.status(409).json({ error: `renderStatus is '${draft.renderStatus}', must be 'ready_to_render'` });
        return;
      }
      assertPublishable(draft);

      const styleType = draft.visualConfig.styleType;
      const spec = getStyleSpec(styleType);

      const activeScript = getActiveVariant(draft);
      if (activeScript) {
        const check = assertNarratorModeMatches(styleType, activeScript.scenes);
        if (!check.ok) {
          res.status(409).json({
            error: `Script is ${check.actual}-narrator but ${spec.label} needs ${check.expected}-narrator. Re-draft the script for this style before rendering.`,
          });
          return;
        }
      }

      if (size && !spec.allowedCanvasSizes.includes(size)) {
        res.status(400).json({ error: `${spec.label} only supports these canvas sizes: ${spec.allowedCanvasSizes.join(", ")}` });
        return;
      }
      if (preset && !spec.allowedQualityPresets.includes(preset)) {
        res.status(400).json({ error: `${spec.label} only supports these quality presets: ${spec.allowedQualityPresets.join(", ")}` });
        return;
      }
      const resolvedSize = size ?? spec.allowedCanvasSizes[0] ?? "9:16";
      const resolvedPreset = preset ?? spec.allowedQualityPresets[spec.allowedQualityPresets.length - 1] ?? "hq";

      if (remarks) logger.info({ draftId, remarks: remarks.slice(0, 500) }, "Render remarks");

      deps.draftsDb.updateDraft(draftId, {
        renderStatus: "rendering",
        renderError: null,
        renderConfig: { size: resolvedSize, preset: resolvedPreset },
        musicEnabled: music !== false,
        // An empty mood means "write one for me", so it must not overwrite a
        // brief a previous render already worked out.
        ...(musicBrief && musicBrief.trim() ? { musicBrief: musicBrief.trim() } : {}),
        musicGainDb: Number.isFinite(musicGainDb) ? Number(musicGainDb) : 0,
      });

      // The dashboard still posts here; the work goes through the timeline.
      // renderFromTimeline compiles one from the active variant when the draft
      // has none, so a plain generate-and-render is unchanged from the user's
      // side, while an edited draft renders its actual edit.
      runUnderRenderLimit(draftId, () => renderFromTimeline(draftId)).catch((err) => {
        logger.error({ err, draftId }, "Video render failed");
        deps.draftsDb.updateDraft(draftId, { renderStatus: "failed", renderError: (err as Error).message });
      });

      res.status(202).json({ success: true, message: "Master rendering pipeline engaged", renderStatus: "rendering" });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/cancel-render/:draftId
  router.post("/jobs/cancel-render/:draftId", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const controller = activeRenders.get(draftId);
      if (!controller) {
        res.status(409).json({ error: "no render in flight for this draft" });
        return;
      }
      controller.abort();
      activeRenders.delete(draftId);
      deps.draftsDb.updateDraft(draftId, { renderStatus: "failed", renderError: "Render cancelled by user" });
      res.json({ success: true, renderStatus: "failed" });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/render-timeline — render the draft's explicit timeline
  router.post("/jobs/render-timeline", validate(Bodies.draftOnly), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId } = req.body as { draftId?: string };
      if (!draftId) { res.status(400).json({ error: "draftId is required" }); return; }
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      if (draft.renderStatus === "rendering") {
        res.status(409).json({ error: "a render is already in flight for this draft" });
        return;
      }
      assertPublishable(draft);

      deps.draftsDb.updateDraft(draftId, { renderStatus: "rendering", renderError: null });
      runUnderRenderLimit(draftId, () => renderFromTimeline(draftId)).catch((err) => {
        logger.error({ err, draftId }, "Timeline render failed");
        deps.draftsDb.updateDraft(draftId, { renderStatus: "failed", renderError: (err as Error).message });
      });

      res.status(202).json({ success: true, renderStatus: "rendering" });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/jobs/export-presets — what the export panel can offer
  router.get("/jobs/export-presets", (_req: Request, res: Response) => {
    res.json({ presets: EXPORT_PRESETS.map(({ id, label, blurb }) => ({ id, label, blurb })) });
  });

  // POST /api/jobs/export/:draftId — turn the finished master into deliverables
  //
  // Synchronous rather than queued: these are transcodes of an existing file,
  // measured in seconds, and making the caller poll for something that finishes
  // before the poll interval elapses is worse than making them wait.
  router.post("/jobs/export/:draftId", validate(Bodies.exportPresets), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const { presets, destination } = (req.body ?? {}) as { presets?: string[]; destination?: string };
      // Grounding first, so an ungrounded draft is refused as that whatever else is missing.
      assertPublishable(draft);
      if (!isDestination(destination)) {
        res.status(400).json({ error: `destination is required, one of: ${DESTINATION_IDS.join(", ")}` });
        return;
      }
      assertPublishable(draft, destination);

      const master = path.resolve(deps.outputBase, draftId, "final_render.mp4");
      if (!fs.existsSync(master)) {
        res.status(409).json({ error: "no finished render to export — render the draft first" });
        return;
      }

      // The destination's own file, validated against its row; any presets
      // asked for (a web loop, a preview) are extras beside it.
      const exportDir = path.resolve(deps.outputBase, draftId, "exports");
      const deliverable = await exportForDestination(master, exportDir, destination);
      const extras = Array.isArray(presets) && presets.length ? await exportMaster(master, exportDir, presets) : [];
      const files = [deliverable, ...extras];
      // The checklist covers this destination and every other one already decided.
      const decided = DESTINATION_IDS.filter((d) => d !== destination && draft.disclosures?.[d]);
      const checklist = path.join(exportDir, "DISCLOSURE.md");
      fs.mkdirSync(exportDir, { recursive: true });
      fs.writeFileSync(checklist, renderDisclosureChecklist(draft.topic, draft.disclosures ?? {}, [destination, ...decided]), "utf8");
      // Flagged, never blocked (owner decision): the pack says what is wrong
      // with the render, and the export goes ahead.
      const dest = DESTINATIONS[destination];
      const qualityFlags = [
        ...renderFlags(draft.renderQuality),
        ...safeZoneFlags(draft.renderQuality?.scenes ?? [], dest),
      ];
      const qualityFile = path.join(exportDir, "QUALITY.md");
      fs.writeFileSync(qualityFile, renderQualityMarkdown(dest, qualityFlags, !!draft.renderQuality), "utf8");
      res.json({
        destination,
        disclosure: toOutputUrl(checklist),
        quality: toOutputUrl(qualityFile),
        qualityFlags,
        files: files.map((f) => ({
          ...f,
          // Absolute paths do not belong in an API response; the static handler
          // serves everything under outputBase.
          file: undefined,
          url: toOutputUrl(f.file),
          sizeMB: Number((f.sizeBytes / 1048576).toFixed(2)),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/disclosure/:draftId — record the AI / synthetic-content
  // decision for one destination. Export refuses a destination without one.
  router.post("/jobs/disclosure/:draftId", validate(Bodies.recordDisclosure), (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const { destination, aiLabel, reason } = (req.body ?? {}) as { destination?: string; aiLabel?: "label" | "none"; reason?: string };
      if (!isDestination(destination)) {
        res.status(400).json({ error: `destination is required, one of: ${DESTINATION_IDS.join(", ")}` });
        return;
      }
      if (aiLabel !== "label" && aiLabel !== "none") {
        res.status(400).json({ error: 'aiLabel is required: "label" or "none"' });
        return;
      }
      if (aiLabel === "none" && !reason?.trim()) {
        res.status(400).json({ error: "a reason is required when no AI label will be applied" });
        return;
      }
      const decision: DisclosureDecision = { aiLabel, decidedAt: new Date().toISOString(), ...(reason?.trim() ? { reason: reason.trim() } : {}) };
      const disclosures = { ...(draft.disclosures ?? {}), [destination]: decision };
      deps.draftsDb.updateDraft(draftId, { disclosures });
      res.json({ draftId, disclosures });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/jobs/render-status/:draftId
  router.get("/jobs/render-status/:draftId", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft   = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const renderPath = draft.renderStatus === "done"
        ? toOutputUrl(path.resolve(deps.outputBase, draftId, "final_render.mp4"))
        : null;
      res.json({ renderStatus: draft.renderStatus, renderPath, renderError: draft.renderError ?? null });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/patch-timeline
  router.post("/jobs/patch-timeline", validate(Bodies.patchTimeline), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId, chatCommand } = req.body as { draftId?: string; chatCommand?: string };
      if (!draftId || !chatCommand?.trim()) {
        res.status(400).json({ error: "draftId and chatCommand are required" });
        return;
      }

      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      assertPublishable(draft);
      const researchPack = draft.researchPack;
      if (!researchPack) {
        res.status(409).json({ error: "This draft has no verified research to re-check a patch against. Regenerate it with research." });
        return;
      }

      const { targetSceneId, updatedScript } = await deps.scriptwriter.interpretTimelinePatch(draft, chatCommand);

      const activeVariantKey = resolveActiveVariantKey(draft);
      if (!activeVariantKey) { res.status(409).json({ error: "draft has no script variant to patch" }); return; }
      const scriptBeforePatch = draft.variants[activeVariantKey];
      const updatedVariants  = { ...draft.variants, [activeVariantKey]: updatedScript };
      // Puts the draft back exactly as it was, so a failed patch can't leave new
      // text over old audio, or an unchecked script marked as checked.
      const rollBack = (audioFields: Partial<Pick<ScriptDraft, "audioStatus" | "audioError">>) =>
        deps.draftsDb.updateDraft(draftId, {
          variants: draft.variants,
          grounded: draft.grounded,
          groundingNote: draft.groundingNote ?? null,
          ...audioFields,
        });

      deps.draftsDb.updateDraft(draftId, {
        variants:    updatedVariants,
        audioStatus: "generating",
        ...clearedByEdit(`Scene ${String(targetSceneId)} patched from chat ("${chatCommand.slice(0, 80)}")`),
      });

      // The patch re-renders straight away, and render refuses an unchecked
      // script, so re-check the new wording now, before paying for its voice.
      const check = await checkScriptsAgainstPack(researchPack, { [activeVariantKey]: updatedScript }, draftId)
        .catch((err: Error) => { rollBack({ audioStatus: draft.audioStatus }); throw err; });
      if (!check.ok) {
        rollBack({ audioStatus: draft.audioStatus });
        res.status(409).json({
          error: "The patched wording says things the sources don't support, so it was not applied.",
          unsupported: check.unsupported,
        });
        return;
      }
      deps.draftsDb.updateDraft(draftId, restoredByRecheck());

      const targetIdx = updatedScript.scenes.findIndex(
        (s) => String(s.sceneId) === String(targetSceneId)
      );
      const patchedScene = targetIdx === -1 ? undefined : updatedScript.scenes[targetIdx];
      const sceneText = patchedScene?.audio.text?.trim();

      const sceneAudioDir = path.resolve(deps.outputBase, draftId, "voiceover_scenes");
      if (!fs.existsSync(sceneAudioDir)) fs.mkdirSync(sceneAudioDir, { recursive: true });
      const audioPath = path.join(sceneAudioDir, `scene_${targetIdx}_${targetSceneId}.mp3`);
      const timestampPath = audioPath.replace(/\.mp3$/, ".timestamps.json");

      if (!sceneText) {
        rollBack({ audioStatus: draft.audioStatus });
        res.status(400).json({ error: `scene '${targetSceneId}' has no audio text to synthesize` });
        return;
      }

      try {
        const voiceId = draft.voiceId || process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;
        const isEdgeScene = targetIdx === 0 || targetIdx === updatedScript.scenes.length - 1;

        const patchTtsText = applyEmphasisMarkup(sceneText, patchedScene?.audio.emphasis);
        const result = await spend("tts.patch", draftId, ESTIMATE.tts(patchTtsText.length), () =>
          getElevenLabsClient().textToSpeech.convertWithTimestamps(
          voiceId,
          {
            text: patchTtsText,
            modelId: "eleven_multilingual_v2",
            outputFormat: "mp3_44100_128",
            voiceSettings: buildVoiceSettings(updatedScript.framework, patchedScene?.speakerId, isEdgeScene),
          },
          { timeoutInSeconds: 25 }
        ), () => ({
          agentName: "voice", provider: "elevenlabs", action: "tts_convert",
          modelOrAction: "tts", unitsUsed: patchTtsText.length, unitType: "characters",
        }));

        fs.writeFileSync(audioPath, Buffer.from(result.audioBase64, "base64"));

        if (result.alignment) {
          fs.writeFileSync(timestampPath, JSON.stringify({
            characters: result.alignment.characters,
            character_start_times_seconds: result.alignment.characterStartTimesSeconds,
            character_end_times_seconds: result.alignment.characterEndTimesSeconds,
          }));
        } else {
          try { fs.unlinkSync(timestampPath); } catch { /* ignore */ }
        }

        await trimTrailingSilence(audioPath);
        // Same polish the full generate applies, or a chat-patched scene would
        // come back audibly rawer than the scenes either side of it.
        await polishNarrationClip(audioPath, { speakerId: patchedScene?.speakerId });

        deps.draftsDb.updateDraft(draftId, { audioStatus: "ready" });
      } catch (ttsErr) {
        logger.error({ err: ttsErr, draftId }, "ElevenLabs TTS failed");
        rollBack({ audioStatus: "failed", audioError: (ttsErr as Error).message });
        res.status(500).json({ error: `ElevenLabs synthesis failed: ${(ttsErr as Error).message}` });
        return;
      }

      const chunkPath = await runUnderRenderLimit(draftId, () => renderRealVideoPatch(draftId, targetSceneId));
      const finalPath = path.resolve(deps.outputBase, draftId, "final_render.mp4");

      res.json({
        success:         true,
        targetSceneId,
        updatedScript,
        paths: {
          audioChunk:  toOutputUrl(audioPath),
          videoChunk:  toOutputUrl(chunkPath),
          finalRender: toOutputUrl(finalPath),
        },
      });

      void distillAndStore({
        source: "patch-timeline",
        provenance: { draftId, variantId: activeVariantKey, targetSceneId: String(targetSceneId) },
        styleType: draft.visualConfig.styleType,
        framework: scriptBeforePatch?.framework,
        platform: draft.visualConfig.platform,
        feedbackText: chatCommand,
        before: JSON.stringify(scriptBeforePatch?.scenes ?? []),
        after: JSON.stringify(updatedScript.scenes),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
