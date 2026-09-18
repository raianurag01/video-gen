import path from "path";
import fs from "fs";
import { DraftsDB, StyleType, getActiveVariant } from "../pipeline/db";
import { StyleDirectorAgent } from "../agents/styleDirector";
import { AssetMatcherAgent } from "../agents/assetMatcher";
import { VideoRenderer, type NarrationOutput } from "./videoRenderer";
import { resolveRenderPreset } from "./renderPresets";
import { masterMixMusic } from "./audioMaster";
import { composeScore } from "./musicComposer";
import { spend, ESTIMATE } from "../core/budgetGuard";
import { resolveArtStyle } from "../pipeline/artStyleSpec";
import { probeMediaDuration } from "../core/ffmpeg";
import { financialLedger } from "../core/financialLedger";
import { planTimelineRender } from "../pipeline/timelineCompiler";
import { timelineDuration, type Timeline } from "../pipeline/timeline";
import { compileTimelineFromDraft } from "../pipeline/draftTimeline";
import { buildManifest, renderCredits, type AssetRecord } from "../pipeline/provenance";
import { createHash } from "crypto";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { logger } from "../core/logger";

/**
 * Everything a render does, from a draft to final_render.mp4: building the
 * scene inputs, the presenter (HeyGen) path, the timeline path, the music
 * master and the asset manifest. It lived inside the route factory, so the
 * HTTP layer and the pipeline could only be read, and changed, together.
 */
export interface RenderPipelineDeps {
  draftsDb: DraftsDB;
  styleDirector: StyleDirectorAgent;
  assetMatcher: AssetMatcherAgent;
  outputBase: string;
}

const STAGE_BY_STYLE: Record<StyleType, string | null> = {
  presenter:     null,
  whiteboard:    "whiteboard.html",
  typography:    "typography.html",
  stock_footage: "index.html",
  // No stage. A photo story is composed entirely in ffmpeg, which is why it is
  // the one style that is genuinely resolution-independent.
  photo_story: null,
};
const HEYGEN_API_BASE = "https://api.heygen.com";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function heygenFetch(pathname: string, init: RequestInit = {}) {
  const apiKey = process.env.HEYGEN_API_KEY ?? "";
  return fetch(`${HEYGEN_API_BASE}${pathname}`, {
    ...init,
    headers: { "X-Api-Key": apiKey, ...(init.headers ?? {}) },
  });
}

function draftScenesToRendererScenes(scenes: any[], totalSeconds: number) {
  return scenes.map((s, idx) => {
    const next = scenes[idx + 1];
    const durationEstimate = Math.max(0.5, (next ? next.visual.timestamp : totalSeconds) - s.visual.timestamp);
    const actionMarker: "zoom_in" | "zoom_out" | "none" =
      s.visual.transition === "ping" ? "zoom_in" :
      s.visual.transition === "smash_cut" ? "zoom_out" : "none";
    return {
      sceneId: s.sceneId,
      text: s.audio.text,
      visualCue: s.visual.action,
      durationEstimate,
      // Held as silence after this scene's narration. The last scene has
      // nothing to separate from, so it ends when the narration does.
      pauseAfter: next ? (s.audio?.pauseAfter ?? 0) : 0,
      actionMarker,
      speakerId: s.speakerId,
      transitionIn: s.visual.transition,
    };
  });
}

export function createRenderPipeline(deps: RenderPipelineDeps) {
  const WEB_DIR = path.resolve(__dirname, "../web");

  // In-flight full renders, so POST /jobs/cancel-render can actually stop one.
  // Every layer below (Playwright, each ffmpeg spawn) already honours an
  // AbortSignal — until now nothing ever handed them one.
  const activeRenders = new Map<string, AbortController>();

  function toOutputUrl(absPath: string | null | undefined): string | null {
    if (!absPath) return null;
    const rel = path.relative(deps.outputBase, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return "/output/" + rel.replace(/\\/g, "/");
  }

  async function buildRealRenderInputs(draftId: string) {
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft) throw new Error(`Draft ${draftId} not found`);
    const variant = getActiveVariant(draft);
    if (!variant) throw new Error(`Draft ${draftId} has no script variant`);

    const outputDir = path.resolve(deps.outputBase, draftId);
    const sceneAudioDir = path.join(outputDir, "voiceover_scenes");

    const audioPaths = variant.scenes.map((s, idx) => path.join(sceneAudioDir, `scene_${idx}_${s.sceneId}.mp3`));
    const missing = audioPaths.find((p) => !fs.existsSync(p));
    if (missing) {
      throw new Error(`Missing per-scene voiceover audio: ${missing}. Regenerate the voiceover before rendering.`);
    }

    const rendererScenes = draftScenesToRendererScenes(variant.scenes, variant.meta.totalSeconds);

    const styleType = draft.visualConfig.styleType;
    const stagePath = STAGE_BY_STYLE[styleType]
      ? path.join(WEB_DIR, STAGE_BY_STYLE[styleType]!)
      : path.join(WEB_DIR, "index.html");
    const plan = (draft.stylePlan ?? {}) as { scenes?: Array<Record<string, unknown>> };

    let matchedScenes: any[];
    if (styleType === "stock_footage") {
      const kw: Record<number, string> = {};
      for (const s of plan.scenes ?? []) kw[Number(s.sceneId)] = String(s.keyword ?? "");
      matchedScenes = await deps.assetMatcher.matchSceneAssetsWithStock(
        rendererScenes, kw, path.join(outputDir, "stock")
      );
    } else if (styleType === "whiteboard" || styleType === "typography") {
      matchedScenes = rendererScenes;
    } else {
      matchedScenes = await deps.assetMatcher.matchSceneAssets(rendererScenes);
    }

    if (styleType === "whiteboard") {
      const cardsById = new Map((plan.scenes ?? []).map((s) => [Number(s.sceneId), s.cards]));
      const inlineSvg = (cards: any[]): any[] =>
        (cards ?? []).map((c) => {
          if (c && c.svgFile && fs.existsSync(c.svgFile)) {
            try { return { ...c, drawSvg: fs.readFileSync(c.svgFile, "utf8") }; } catch { /* ignore */ }
          }
          return c;
        });
      matchedScenes = matchedScenes.map((s) => ({ ...s, whiteboardCards: inlineSvg(cardsById.get(s.sceneId) as any[]) }));
    } else if (styleType === "typography") {
      const emphById = new Map((plan.scenes ?? []).map((s) => [Number(s.sceneId), s.emphasis]));
      matchedScenes = matchedScenes.map((s) => ({ ...s, typographyEmphasis: emphById.get(s.sceneId) ?? [] }));
    }

    const timestamps: Record<number, unknown> = {};
    variant.scenes.forEach((s, idx) => {
      const tsPath = path.join(sceneAudioDir, `scene_${idx}_${s.sceneId}.timestamps.json`);
      if (fs.existsSync(tsPath)) {
        try {
          timestamps[s.sceneId] = JSON.parse(fs.readFileSync(tsPath, "utf8"));
        } catch { /* ignore */ }
      }
    });

    const narration: NarrationOutput = {
      style: variant.framework,
      lines: variant.scenes.map((s) => ({
        sceneId: s.sceneId,
        ssml: `<speak>${s.audio.text}</speak>`,
        plainText: s.audio.text,
        pace: variant.meta.targetWpm >= 150 ? "fast" : variant.meta.targetWpm <= 135 ? "slow" : "medium",
        emphasis: s.audio.emphasis,
      })),
      totalEstimatedSeconds: variant.meta.totalSeconds,
    };

    return {
      matchedScenes,
      audioPaths,
      narration,
      timestamps,
      stagePath,
      themeColors: draft.visualConfig.themeColors,
      scenesDir: path.join(outputDir, "scenes"),
      finalOutputPath: path.join(outputDir, "final_render.mp4"),
    };
  }

  async function renderPresenterVideo(draftId: string): Promise<void> {
    if (!process.env.HEYGEN_API_KEY) {
      throw new Error("HEYGEN_API_KEY must be set in .env to render the presenter style.");
    }
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft) throw new Error(`Draft ${draftId} not found`);
    const variant = getActiveVariant(draft);
    if (!variant) throw new Error(`Draft ${draftId} has no script variant`);

    const script = variant.scenes.map((s) => s.audio.text).join(" ").trim();
    if (!script) throw new Error("Script has no text to speak.");

    const plan = (draft.stylePlan ?? {}) as { avatarId?: string; voiceId?: string };
    const avatarId = plan.avatarId || process.env.HEYGEN_AVATAR_ID;
    const voiceId  = plan.voiceId  || process.env.HEYGEN_VOICE_ID;
    if (!avatarId || !voiceId) {
      throw new Error("Presenter needs a HeyGen avatar and voice — pick them in Style Setup or set HEYGEN_AVATAR_ID / HEYGEN_VOICE_ID.");
    }

    const dimension = draft.renderConfig?.size === "16:9"
      ? { width: 1280, height: 720 }
      : { width: 720, height: 1280 };

    // The only call in the pipeline that can outspend the entire video budget on
    // its own, and it had no gate. Estimated from the script's own duration,
    // which is what HeyGen bills against.
    const estSeconds = Math.max(1, Math.round(variant.meta.totalSeconds || 30));
    const createRes = await spend("heygen.render", draftId, ESTIMATE.heygen(estSeconds), () =>
      heygenFetch("/v2/video/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        video_inputs: [{
          character: { type: "avatar", avatar_id: avatarId, avatar_style: "normal" },
          voice: { type: "text", input_text: script, voice_id: voiceId },
        }],
        dimension,
      }),
    }));
    const createData = await createRes.json() as { error?: unknown; data?: { video_id?: string } };
    if (!createRes.ok || createData.error || !createData.data?.video_id) {
      throw new Error(`HeyGen generate failed: ${JSON.stringify(createData.error ?? createData)}`);
    }
    const videoId = createData.data.video_id;

    const POLL_INTERVAL_MS = 4000;
    const MAX_POLL_ATTEMPTS = 150;
    let outputUrl: string | null = null;
    for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
      await sleep(POLL_INTERVAL_MS);
      const statusRes = await heygenFetch(`/v1/video_status.get?video_id=${videoId}`);
      const statusData = await statusRes.json() as { data?: { status?: string; video_url?: string; error?: unknown } };
      const status = statusData.data?.status;
      if (status === "completed") { outputUrl = statusData.data?.video_url ?? null; break; }
      if (status === "failed") throw new Error(`HeyGen render failed: ${JSON.stringify(statusData.data?.error ?? statusData)}`);
    }
    if (!outputUrl) throw new Error("HeyGen render polling timed out");

    const outputDir = path.resolve(deps.outputBase, draftId);
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    const finalPath = path.join(outputDir, "final_render.mp4");

    const dl = await fetch(outputUrl);
    if (!dl.ok || !dl.body) throw new Error("failed to download HeyGen video");
    await streamPipeline(
      Readable.fromWeb(dl.body as import("node:stream/web").ReadableStream<Uint8Array>),
      fs.createWriteStream(finalPath)
    );

    // Record what it actually cost, measured off the delivered file rather than
    // the script estimate. Without this the gate above can never accumulate:
    // spend() reads the ledger, so an unrecorded provider is invisible to the
    // cap no matter how many times it runs — and this is the priciest of them.
    try {
      const actualSeconds = probeMediaDuration(finalPath) || estSeconds;
      financialLedger.record({
        draftId,
        agentName: "videoRenderer",
        provider: "heygen",
        action: "avatar_render",
        modelOrAction: "avatar_render",
        unitsUsed: Math.round(actualSeconds),
        unitType: "seconds",
      });
    } catch { /* never fail a finished render over bookkeeping */ }

    deps.draftsDb.updateDraft(draftId, { renderStatus: "done" });
  }

  // Final audio master: composes (or reuses) a score and mixes it under the
  // narration. Shared by the full render AND the single-scene patch — a patch
  // rebuilds final_render.mp4 by re-concatenating chunks, which throws away the
  // mastered audio from the previous pass, so it has to run again or the edit
  // silently ships a video with no music.
  /**
   * Appends one asset to the draft's manifest.
   *
   * Accumulated on the draft rather than assembled at the end, because the
   * pieces are produced at different moments — pictures during the photo-story
   * build, the score during the master pass — and whichever ran last would
   * otherwise overwrite the others.
   */
  function recordAsset(draftId: string, record: AssetRecord): void {
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft) return;
    const existing = Array.isArray(draft.assetManifest) ? (draft.assetManifest as AssetRecord[]) : [];
    // Same role and file twice means a re-render, not a second asset.
    const deduped = existing.filter((a) => !(a.role === record.role && a.file === record.file));
    deps.draftsDb.updateDraft(draftId, { assetManifest: [...deduped, record] });
  }

  /**
   * Writes assets.json and CREDITS.txt beside the finished video.
   *
   * Both, deliberately: the JSON is for anything that wants to read it back,
   * and the text file is what a person actually pastes into a description box.
   */
  function writeManifest(draftId: string): void {
    try {
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) return;
      const assets = Array.isArray(draft.assetManifest) ? (draft.assetManifest as AssetRecord[]) : [];

      if (draft.voiceId) {
        assets.push({
          role: "narration",
          file: "voiceover_scenes/",
          origin: { kind: "narration", provider: "elevenlabs", voiceId: draft.voiceId },
        });
      }

      const manifest = buildManifest(draftId, draft.topic, assets);
      const dir = path.resolve(deps.outputBase, draftId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "assets.json"), JSON.stringify(manifest, null, 2), "utf8");
      fs.writeFileSync(path.join(dir, "CREDITS.txt"), renderCredits(manifest), "utf8");
      logger.info(`[VIDEO RENDER] draft ${draftId} — wrote assets.json and CREDITS.txt`);
    } catch (err) {
      // Never fail a finished render over a bookkeeping file.
      logger.error({ draftId, error: (err as Error).message }, "Asset manifest write failed");
    }
  }

  async function applyMusicMaster(draftId: string, finalOutputPath: string, styleType: StyleType, signal?: AbortSignal): Promise<void> {
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft || draft.musicEnabled === false) return;
    try {
      const variant = getActiveVariant(draft);
      const durationSeconds = probeMediaDuration(finalOutputPath) || variant?.meta.totalSeconds || 0;
      if (durationSeconds <= 0) return;
      const brief = draft.musicBrief
        || (variant ? await deps.styleDirector.buildMusicBrief(draft.topic, variant, styleType, draftId) : null);
      const musicPath = brief
        ? await spend("music.compose", draftId, ESTIMATE.music(), () =>
            composeScore(brief, Math.round(durationSeconds * 1000), draftId))
        : null;
      if (musicPath) {
        await masterMixMusic(finalOutputPath, musicPath, durationSeconds, signal, draft.musicGainDb ?? 0);
        deps.draftsDb.updateDraft(draftId, { musicBrief: brief });
        recordAsset(draftId, {
          role: "score",
          file: path.basename(musicPath),
          origin: { kind: "music", provider: "elevenlabs", brief: brief ?? "" },
        });
        logger.info(`[VIDEO RENDER] draft ${draftId} — background score mixed in`);
      } else {
        logger.info(`[VIDEO RENDER] draft ${draftId} — no music (compose unavailable), shipping narration-only`);
      }
    } catch (musicErr) {
      logger.error({ draftId, error: (musicErr as Error).message }, "Music step failed; shipping without music");
    }
  }


  // Renders from the explicit timeline rather than variant.scenes[]. This is the
  // path that can express an actual edit — reordered segments, imported footage,
  // and a content-addressed cache so only what changed gets re-rendered.
  async function renderFromTimeline(draftId: string): Promise<void> {
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft) throw new Error(`Draft ${draftId} not found`);

    const timeline: Timeline | null = draft.timeline ?? compileTimelineFromDraft(deps.draftsDb, draftId);
    if (!timeline || timeline.segments.length === 0) {
      throw new Error(`Draft ${draftId} has no timeline to render`);
    }

    // Narration is only required by GENERATED segments — those are stage scenes
    // whose length and karaoke subtitles both come from a per-scene MP3. A
    // timeline made entirely of images or imported footage needs none, and
    // demanding it failed every photo story with "regenerate the voiceover"
    // for audio that was never going to exist.
    const needsNarration = timeline.segments.some((seg) => seg.kind === "generated");

    const inputs = needsNarration
      ? await buildRealRenderInputs(draftId)
      : {
          matchedScenes: [] as any[],
          audioPaths: [] as string[],
          narration: { style: "", lines: [], totalEstimatedSeconds: 0 },
          timestamps: undefined as unknown,
          stagePath: "",
          themeColors: draft.visualConfig.themeColors,
          finalOutputPath: path.resolve(deps.outputBase, draftId, "final_render.mp4"),
        };
    const { matchedScenes, audioPaths, narration, timestamps, stagePath, themeColors, finalOutputPath } = inputs;
    const renderPreset = resolveRenderPreset(draft.renderConfig?.size, draft.renderConfig?.preset);
    const artStyle = resolveArtStyle(draft.visualConfig.artStyle);

    const sceneById = new Map(matchedScenes.map((sc: any) => [sc.sceneId, sc]));
    const audioBySceneId = new Map(matchedScenes.map((sc: any, i: number) => [sc.sceneId, audioPaths[i]]));

    // Everything that affects a generated chunk's pixels but does NOT live on the
    // timeline. Omitting anything here means the cache will happily serve a stale
    // chunk after that input changes.
    const fingerprints: Record<string, string> = {};
    for (const seg of timeline.segments) {
      if (seg.kind !== "generated") continue;
      const scene = sceneById.get(seg.sceneId);
      const audioPath = audioBySceneId.get(seg.sceneId);
      let audioStamp = "";
      if (audioPath && fs.existsSync(audioPath)) {
        const st = fs.statSync(audioPath);
        audioStamp = `${st.size}:${st.mtimeMs}`;
      }
      fingerprints[seg.id] = createHash("sha1").update(JSON.stringify({
        scene: scene ?? null,
        line: narration.lines.find((l) => l.sceneId === seg.sceneId) ?? null,
        audioStamp,
        stagePath,
        themeColors,
        artStyle,
      })).digest("hex");
    }

    const cacheDir = path.resolve(deps.outputBase, draftId, "chunks");
    const plan = planTimelineRender(timeline, { cacheDir, preset: renderPreset, fingerprints });

    const controller = new AbortController();
    activeRenders.set(draftId, controller);
    try {
      const renderer = new VideoRenderer({});
      await renderer.renderTimeline(plan, {
        cacheDir,
        finalOutputPath,
        preset: renderPreset,
        signal: controller.signal,
        transitionsIn: timeline.segments.map((seg) =>
          seg.kind === "generated" ? sceneById.get(seg.sceneId)?.transitionIn : "cut"
        ),
        // One entry per seam, in order. Where the timeline declares nothing the
        // entry is null and the legacy scene-derived value above is used, so an
        // untouched draft renders exactly as it did before transitions existed.
        transitions: timeline.segments.slice(0, -1).map((seg) => {
          const tr = timeline.transitions?.find((x) => x.from === seg.id);
          return tr ? { type: tr.type, duration: tr.duration } : null;
        }),
        renderGenerated: async (unit, outputPath) => {
          const seg = unit.segment;
          if (seg.kind !== "generated") throw new Error("renderGenerated called for a source segment");
          const scene = sceneById.get(seg.sceneId);
          const audioPath = audioBySceneId.get(seg.sceneId);
          if (!scene || !audioPath) {
            throw new Error(`timeline segment '${seg.id}' references scene ${seg.sceneId}, which is not in the active script`);
          }
          await renderer.renderSceneChunk(
            scene, audioPath, outputPath, narration, timestamps, matchedScenes,
            controller.signal, stagePath, renderPreset, themeColors, artStyle,
            unit.stageEffects
          );
        },
      });

      // Sound design is derived from scripted scene transitions, so it has
      // nothing to say about a timeline with no generated scenes in it.
      if (needsNarration) {
        await renderer.applySoundEffects(
          timeline.segments.map((seg) => seg.kind === "generated" ? sceneById.get(seg.sceneId) ?? {} : {}),
          plan.map((u) => u.chunkPath),
          finalOutputPath,
          controller.signal
        );
      }
      await applyMusicMaster(draftId, finalOutputPath, draft.visualConfig.styleType, controller.signal);
    } finally {
      activeRenders.delete(draftId);
    }

    writeManifest(draftId);
    deps.draftsDb.updateDraft(draftId, { renderStatus: "done" });
    logger.info(`[TIMELINE RENDER] draft ${draftId} — done (${timelineDuration(timeline).toFixed(2)}s)`);
  }

  async function renderRealVideoPatch(draftId: string, targetSceneId: string): Promise<string> {
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft) throw new Error(`Draft ${draftId} not found`);
    const { matchedScenes, audioPaths, narration, timestamps, stagePath, themeColors, scenesDir, finalOutputPath } =
      await buildRealRenderInputs(draftId);

    const targetIdx = matchedScenes.findIndex((s) => String(s.sceneId) === String(targetSceneId));
    if (targetIdx === -1) throw new Error(`Scene ${targetSceneId} not found in draft ${draftId}`);

    if (!fs.existsSync(scenesDir)) fs.mkdirSync(scenesDir, { recursive: true });

    const renderPreset = resolveRenderPreset(draft.renderConfig?.size, draft.renderConfig?.preset);

    const renderer = new VideoRenderer({});
    const targetChunkPath = path.join(scenesDir, `scene_${matchedScenes[targetIdx].sceneId}.mp4`);
    await renderer.renderSceneChunk(
      matchedScenes[targetIdx], audioPaths[targetIdx], targetChunkPath, narration, timestamps, matchedScenes, undefined, stagePath, renderPreset, themeColors, resolveArtStyle(draft.visualConfig.artStyle)
    );

    const scenePaths = matchedScenes.map((s: any) => path.join(scenesDir, `scene_${s.sceneId}.mp4`));
    const missingChunk = scenePaths.find((p) => !fs.existsSync(p));
    if (missingChunk) {
      throw new Error(`Missing rendered chunk '${missingChunk}' — run a full render before patching individual scenes.`);
    }

    await renderer.concatScenes(scenePaths, scenesDir, finalOutputPath, undefined, matchedScenes.map((s: any) => s.transitionIn), renderPreset);

    // The re-concat above rebuilt final_render.mp4 from raw chunks, discarding
    // the SFX and music the previous pass had baked in — re-apply both so a
    // timeline patch doesn't silently strip the whole video's sound design.
    await renderer.applySoundEffects(matchedScenes, scenePaths, finalOutputPath);
    await applyMusicMaster(draftId, finalOutputPath, draft.visualConfig.styleType);

    deps.draftsDb.updateDraft(draftId, { renderStatus: "done" });
    return targetChunkPath;
  }

  return { activeRenders, toOutputUrl, renderFromTimeline, renderRealVideoPatch };
}
