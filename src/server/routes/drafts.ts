import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { randomUUID } from "crypto";
import {
  extractDocumentText,
  UnsupportedDocumentError,
  EmptyDocumentError,
} from "../../pipeline/documentText";
import { DraftsDB, ScriptDraft, getActiveVariant, type StyleType } from "../../pipeline/db";
import { ScriptwriterAgent } from "../../agents/scriptWriter";
import { resolveStyleType, assertNarratorModeMatches } from "../../pipeline/styleSpec";
import { resolvePlatform, type Platform } from "../../pipeline/platformSpec";
import { collectSources, assertPublishable, clearedByEdit, restoredByRecheck, timelineWording } from "../../pipeline/grounding";
import { checkScriptsAgainstPack, type UnsupportedSentence } from "../../pipeline/groundingCheck";
import { spend, ESTIMATE, METERED_INSIDE } from "../../core/budgetGuard";
import { DESTINATIONS, isDestination } from "../../pipeline/destinationSpec";
import { resolveDeliveryPreset, needsNarration, type DeliveryPresetId } from "../../pipeline/deliverySpec";
import { distillAndStore } from "../../pipeline/agentMemory";
import { ResearcherAgent } from "../../agents/researcher";
import type { ResearchPack } from "../../agents/researcher/schemas";
import { validateScript, ScriptValidationResult } from "../../agents/scriptCritic/validators";
import { logger } from "../../core/logger";
import type { Script } from "../../agents/scriptWriter";
import { PublisherAgent, Platform as PublishPlatform, attachSources } from "../../agents/publisher";
import { validate } from "../middleware/validate";
import { Bodies, draftIdParam, isValidDraftId } from "../schemas";

const VALID_PUBLISH_PLATFORMS: PublishPlatform[] = ["youtube", "instagram", "x"];
function resolvePublishPlatform(v: unknown): PublishPlatform {
  // A destination id writes metadata the way its row says to.
  if (isDestination(v)) return DESTINATIONS[v].metadataStyle;
  return VALID_PUBLISH_PLATFORMS.includes(v as PublishPlatform) ? (v as PublishPlatform) : "youtube";
}

interface GeneratedScripts {
  topic: string;
  variants: ScriptDraft["variants"];
  researchPack: ScriptDraft["researchPack"];
  grounded: boolean;
  groundingNote?: string | null;
  groundingUnsupported?: UnsupportedSentence[];
  sources: string[];
  /** The deterministic validator's verdict per variant; picks the active one. */
  validations?: Record<string, ScriptValidationResult>;
  styleType: StyleType;
  platform: Platform;
  deliveryPreset: DeliveryPresetId;
}

/**
 * Stores freshly generated scripts: over `existing` when regenerating it, else
 * as a new draft under `id`. A regeneration resets everything made from the
 * old script (voice, style plan, render), because none of it matches the new one.
 */
function storeGeneratedDraft(
  draftsDb: DraftsDB,
  existing: ScriptDraft | undefined,
  id: string,
  g: GeneratedScripts
) {
  // The first variant that passes the length rule is the one voiced next; a
  // failing one never becomes active while another passes.
  const ids = Object.keys(g.variants);
  const lengthFailure = (id: string) => g.validations?.[id]?.hardFailures.find((f) => f.startsWith("H_DURATION")) ?? null;
  const passing = ids.find((id) => !lengthFailure(id));
  const script = {
    topic: g.topic,
    variants: g.variants,
    activeVariantId: passing ?? ids[0] ?? null,
    lengthBlocked: passing || ids.length === 0 ? null : `No variant passes the length rule. ${lengthFailure(ids[0])}`,
    researchPack: g.researchPack,
    grounded: g.grounded,
    groundingNote: g.groundingNote ?? null,
    groundingUnsupported: g.groundingUnsupported ?? [],
    sources: g.sources,
  };
  const pacing = { styleType: g.styleType, platform: g.platform, deliveryPreset: g.deliveryPreset };
  if (existing) {
    return draftsDb.updateDraft(existing.id, {
      ...script,
      visualConfig: { ...existing.visualConfig, ...pacing },
      audioStatus: "idle",
      audioPath: null,
      stylePlan: null,
      styleSetupComplete: false,
      renderStatus: "draft",
      renderError: null,
      renderConfig: null,
    });
  }
  const draft = {
    id,
    createdAt: new Date().toISOString(),
    ...script,
    visualConfig: { avatarId: null, themeColors: ["#2A2312", "#FFBE0B"], ...pacing },
  };
  draftsDb.saveDraft(draft);
  return draft;
}

interface RouteDependencies {
  draftsDb: DraftsDB;
  scriptwriter: ScriptwriterAgent;
  outputBase: string;
}

const RESEARCH_UPLOAD_DIR = path.resolve(__dirname, "../../../uploads/research");
if (!fs.existsSync(RESEARCH_UPLOAD_DIR)) fs.mkdirSync(RESEARCH_UPLOAD_DIR, { recursive: true });

const researchUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, RESEARCH_UPLOAD_DIR),
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname)}`),
  }),
});

// Deterministic, zero-token validation pass over freshly generated variants — CTA presence,
// scene-count range, narrator-mode invariant, duration-vs-platform-window. Logs findings now;
// full LLM critic + repair loop (ScriptCritic) is a follow-up, this just stops issues from
// going unnoticed in the meantime.
function validateVariants(
  variants: Record<string, Script>,
  styleType: string,
  platform?: string
): Record<string, ScriptValidationResult> {
  const results: Record<string, ScriptValidationResult> = {};
  for (const [variantId, script] of Object.entries(variants)) {
    const result = validateScript(script, resolveStyleType(styleType), platform);
    results[variantId] = result;
    if (result.hardFailures.length > 0) {
      logger.warn({ variantId, hardFailures: result.hardFailures }, "Script variant failed deterministic validation");
    } else if (result.softWarnings.length > 0) {
      logger.info({ variantId, softWarnings: result.softWarnings }, "Script variant has soft validation warnings");
    }
  }
  return results;
}

// Shared by /jobs/draft-script and /jobs/upload-research (the dashboard's and MCP's actual entry
// points) so both benefit from the same verified ResearchPack (angle/spine/claims/guardrails)
// that /jobs/research always used — instead of only the dedicated endpoint nobody actually calls.
// Falls back to the raw-text path used before this existed if the Researcher itself fails (source
// too thin, verification exhausted its repairs) rather than introducing a new hard failure mode
// on flows that never used to be able to fail this way.
/**
 * The draft's id, minted BEFORE any paid work starts.
 *
 * It used to be minted by randomUUID() at the point the finished draft was
 * saved — which is AFTER research and scriptwriting have already run. Every
 * Gemini call on a first-time upload therefore recorded `draftId: null`, and
 * `evaluateBudget(draftId)` read ~zero for a draft that had in fact just spent
 * most of its budget. Measured on a live run: 5 TTS calls attributed at Rs 7.28
 * against a whole-day figure of Rs 202.12.
 *
 * Minting first costs nothing (a UUID is free and the row is written later
 * either way) and makes the per-draft cap mean something.
 */
function mintDraftId(existingId?: string): string {
  return existingId ?? randomUUID();
}

async function researchThenGenerate(
  researcher: ResearcherAgent,
  scriptwriter: ScriptwriterAgent,
  sourceText: string,
  resolvedStyle: string,
  resolvedPlatform: string | undefined,
  // Not optional any more. Every paid call below charges this id, so a caller
  // that cannot name a draft cannot be attributed — which is precisely the hole
  // this parameter used to leave open (see the mintDraftId comment below).
  draftId: string,
  enableWebGrounding?: boolean,
  deliveryPreset?: string
): Promise<{ topic: string; variants: Record<string, Script>; researchPack: ResearchPack | null; grounded: boolean; groundingNote?: string; groundingUnsupported?: UnsupportedSentence[]; sources: string[] }> {
  try {
    const researchResult = await researcher.run(
      { sourceText, platform: resolvedPlatform as any, styleHint: resolvedStyle as any },
      { draftId, enableWebGrounding }
    );
    if (researchResult.status !== "failed" && researchResult.pack) {
      const { topic, variants } = await scriptwriter.generateVariants(
        researchResult.pack, resolvedStyle, resolvedPlatform, researchResult.webContext, deliveryPreset, draftId
      );
      return {
        topic: researchResult.pack.topic || topic, variants, researchPack: researchResult.pack,
        ...(await checkNewScripts(researchResult.pack, variants, draftId)),
        sources: collectSources(researchResult.webContext),
      };
    }
    logger.warn({ error: researchResult.error }, "ResearcherAgent failed verification — falling back to raw-text script generation");
  } catch (err) {
    logger.warn({ error: (err as Error).message }, "ResearcherAgent threw — falling back to raw-text script generation");
  }
  const { topic, variants } = await scriptwriter.generateVariants(sourceText, resolvedStyle, resolvedPlatform, null, deliveryPreset, draftId);
  // Nothing verified this script's claims; publish-draft refuses it.
  return { topic, variants, researchPack: null, grounded: false, sources: [] };
}

interface NewScriptGrounding {
  grounded: boolean;
  groundingNote: string;
  groundingUnsupported: UnsupportedSentence[];
}

/**
 * Checks freshly written scripts against the pack they were written from.
 * `grounded` is the check's verdict, never assumed: the writer can add claims
 * the pack does not hold (its own embellishment, or web framing), and only
 * this catches them. A check that cannot run leaves the draft ungrounded.
 */
async function checkNewScripts(pack: ResearchPack, variants: Record<string, Script>, draftId: string): Promise<NewScriptGrounding> {
  try {
    const chars = JSON.stringify(variants).length + JSON.stringify(pack.claims ?? []).length;
    const check = await spend("grounding.check", draftId, ESTIMATE.llm(chars),
      () => checkScriptsAgainstPack(pack, variants, draftId), METERED_INSIDE);
    return check.ok
      ? { grounded: true, groundingNote: `Checked against the sources on ${new Date().toISOString()}.`, groundingUnsupported: [] }
      : {
        grounded: false,
        groundingNote: `The check found ${check.unsupported.length} sentence(s) the sources don't support. Revise them, then re-check.`,
        groundingUnsupported: check.unsupported,
      };
  } catch (err) {
    logger.warn({ draftId, error: (err as Error).message }, "Grounding check of new scripts failed");
    return {
      grounded: false,
      groundingNote: `The claims could not be checked (${(err as Error).message}). Re-check before rendering.`,
      groundingUnsupported: [],
    };
  }
}

function draftScriptMismatch(draft: ScriptDraft): boolean {
  const activeScript = getActiveVariant(draft);
  if (!activeScript) return false;
  return !assertNarratorModeMatches(draft.visualConfig.styleType, activeScript.scenes).ok;
}

export function createDraftsRoutes(deps: RouteDependencies): Router {
  const router = Router();
  router.param("id", draftIdParam);
  const publisher = new PublisherAgent();
  const researcher = new ResearcherAgent();

  function toOutputUrl(absPath: string | null | undefined): string | null {
    if (!absPath) return null;
    const rel = path.relative(deps.outputBase, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return "/output/" + rel.replace(/\\/g, "/");
  }

  // GET /api/jobs/draft/:id
  // POST /api/jobs/draft/:id/active-variant
  // Records which variant the editor is showing, so render / style / voice /
  // patch all act on the SAME script instead of silently defaulting to the
  // first one in insertion order.
  router.post("/jobs/draft/:id/active-variant", validate(Bodies.activeVariant), (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.id);
      const { variantId } = req.body as { variantId?: string };
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      if (!variantId || !draft.variants[variantId]) {
        res.status(400).json({ error: `unknown variantId '${variantId}' for this draft` });
        return;
      }
      deps.draftsDb.updateDraft(draftId, { activeVariantId: variantId });
      res.json({ success: true, activeVariantId: variantId });
    } catch (err) {
      next(err);
    }
  });

  router.get("/jobs/draft/:id", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draft = deps.draftsDb.getDraft(String(req.params.id));
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }
      res.json({
        ...draft,
        audioPath: toOutputUrl(draft.audioPath),
        scriptMismatch: draftScriptMismatch(draft),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/revise-script
  router.post("/jobs/revise-script", validate(Bodies.reviseScript), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId, feedbackText, activeTab } = req.body as {
        draftId?: string;
        feedbackText?: string;
        activeTab?: string;
      };
      if (!draftId || !feedbackText || !activeTab) {
        res.status(400).json({ error: "draftId, feedbackText, and activeTab are required" });
        return;
      }

      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }

      const currentScript = draft.variants[activeTab];
      if (!currentScript) {
        res.status(400).json({ error: `no variant '${activeTab}' in draft` });
        return;
      }

      const revised = await deps.scriptwriter.reviseScript(currentScript, feedbackText, activeTab, draft.visualConfig.styleType, draft.id);

      const updatedVariants = { ...draft.variants, [activeTab]: revised };
      const grounding = clearedByEdit(`Script "${activeTab}" revised by AI ("${feedbackText.slice(0, 80)}")`);
      const updated = deps.draftsDb.updateDraft(draftId, { variants: updatedVariants, ...grounding });
      if (!updated) {
        res.status(500).json({ error: "failed to persist revised draft" });
        return;
      }

      res.json({ draftId, variantId: activeTab, script: revised, ...grounding });

      void distillAndStore({
        source: "revise-script",
        provenance: { draftId, variantId: activeTab },
        styleType: draft.visualConfig.styleType,
        framework: currentScript.framework,
        platform: draft.visualConfig.platform,
        feedbackText,
        before: JSON.stringify(currentScript.scenes),
        after: JSON.stringify(revised.scenes),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/research — Runs ResearcherAgent and generates ResearchPack + Script Brief
  router.post("/jobs/research", validate(Bodies.research), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { sourceText, draftId, platform, styleType, audienceHint, enableWebGrounding, deliveryPreset } = req.body as {
        sourceText?: string;
        draftId?: string;
        platform?: string;
        styleType?: string;
        audienceHint?: string;
        enableWebGrounding?: boolean;
        deliveryPreset?: string;
      };

      if (!sourceText || typeof sourceText !== "string" || !sourceText.trim()) {
        res.status(400).json({ error: "sourceText is required" });
        return;
      }

      const resolvedPlatform = resolvePlatform(platform);
      const resolvedStyle = resolveStyleType(styleType);
      const resolvedDelivery = resolveDeliveryPreset(deliveryPreset);

      const newDraftId = mintDraftId(draftId);
      const researchResult = await researcher.run(
        {
          sourceText,
          platform: resolvedPlatform,
          styleHint: resolvedStyle,
          audienceHint,
        },
        { draftId: newDraftId, enableWebGrounding }
      );

      if (researchResult.status === "failed" || !researchResult.pack) {
        res.status(422).json({
          error: "Research phase failed verification",
          detail: researchResult.error || "Source text failed ResearchPack verification checks",
          verification: researchResult.verification,
          repairs: researchResult.repairs,
        });
        return;
      }

      // Generate script variants from the full verified ResearchPack (angle, spine, claims,
      // platform fit, guardrails) — not just scriptBrief, which threw away everything but the prose.
      const { topic, variants } = await deps.scriptwriter.generateVariants(
        researchResult.pack,
        resolvedStyle,
        resolvedPlatform,
        researchResult.webContext,
        resolvedDelivery,
        newDraftId
      );
      const validations = validateVariants(variants, resolvedStyle, resolvedPlatform);

      const existing = draftId ? deps.draftsDb.getDraft(draftId) : undefined;
      const draft = storeGeneratedDraft(deps.draftsDb, existing, newDraftId, {
        validations,
        topic: researchResult.pack.topic || topic,
        variants,
        researchPack: researchResult.pack,
        ...(await checkNewScripts(researchResult.pack, variants, newDraftId)),
        sources: collectSources(researchResult.webContext),
        styleType: resolvedStyle, platform: resolvedPlatform, deliveryPreset: resolvedDelivery,
      });

      res.json({ success: true, draft, research: researchResult, validations });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/draft-script
  router.post("/jobs/draft-script", validate(Bodies.draftScript), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { researchText, draftId, styleType, platform, forceRedraft, enableWebGrounding, deliveryPreset } = req.body as {
        researchText?: string; draftId?: string; styleType?: string; platform?: string; forceRedraft?: boolean; enableWebGrounding?: boolean; deliveryPreset?: string;
      };
      if (!researchText || typeof researchText !== "string" || !researchText.trim()) {
        res.status(400).json({ error: "researchText is required" });
        return;
      }

      const existing = draftId ? deps.draftsDb.getDraft(draftId) : undefined;
      if (existing && existing.variants && Object.keys(existing.variants).length > 0 && !forceRedraft) {
        res.json(existing);
        return;
      }

      const resolvedStyle = resolveStyleType(styleType);
      const resolvedPlatform = resolvePlatform(platform);
      const resolvedDelivery = resolveDeliveryPreset(deliveryPreset);
      // Minted before the first paid call so research + scriptwriting are
      // charged to this draft rather than to nobody.
      const newDraftId = mintDraftId(existing?.id ?? draftId);
      const { topic, variants, researchPack, grounded, groundingNote, groundingUnsupported, sources } = await researchThenGenerate(
        researcher, deps.scriptwriter, researchText, resolvedStyle, resolvedPlatform, newDraftId, enableWebGrounding, resolvedDelivery
      );
      const validations = validateVariants(variants, resolvedStyle, resolvedPlatform);

      const draft = storeGeneratedDraft(deps.draftsDb, forceRedraft ? existing : undefined, newDraftId, {
        topic, variants, researchPack, grounded, groundingNote, groundingUnsupported, sources, validations,
        styleType: resolvedStyle, platform: resolvedPlatform, deliveryPreset: resolvedDelivery,
      });
      res.json(draft);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/recheck-grounding — check edited narration against the verified
  // research pack. Passing restores `grounded`; failing lists what isn't supported.
  router.post("/jobs/recheck-grounding", validate(Bodies.draftOnly), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId } = req.body as { draftId?: string };
      if (!draftId) { res.status(400).json({ error: "draftId is required" }); return; }
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      if (!draft.researchPack) {
        res.status(409).json({ error: "This draft has no verified research to check against. Regenerate it with research." });
        return;
      }

      // The timeline's captions and text overlays are checked with the script:
      // they are part of what the video claims, and editing them cleared the flag.
      const onScreen = draft.timeline ? timelineWording(draft.timeline) : [];
      const scripts = onScreen.length === 0 ? draft.variants : {
        ...draft.variants,
        on_screen_text: { scenes: onScreen.map((text, i) => ({ sceneId: i + 1, audio: { text } })) } as any,
      };
      const check = await checkScriptsAgainstPack(draft.researchPack, scripts, draftId);
      const grounding = check.ok
        ? restoredByRecheck()
        : {
          grounded: false,
          groundingNote: `Re-check found ${check.unsupported.length} sentence(s) the sources don't support.`,
          groundingUnsupported: check.unsupported,
        };
      deps.draftsDb.updateDraft(draftId, grounding);
      res.json({ draftId, ...grounding, unsupported: check.unsupported });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/publish-draft — real script-grounded metadata generation.
  // Note: this generates publish-ready metadata only; no platform upload integration exists
  // anywhere in this codebase (no YouTube/Instagram/X API client), so nothing is actually posted.
  router.post("/jobs/publish-draft", validate(Bodies.publishDraft), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId, variantId, platform } = req.body as {
        draftId?: string; variantId?: string; platform?: string;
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
      const script = draft.variants[variantId];
      if (!script) {
        res.status(400).json({ error: `no variant '${variantId}' in draft` });
        return;
      }

      assertPublishable(draft);

      const resolvedPlatform = resolvePublishPlatform(platform);
      const researchSnippet = draft.researchPack?.scriptBrief;
      const generated = await publisher.generateMetadata(draft.topic, script, resolvedPlatform, researchSnippet, draftId);
      const metadata = attachSources(generated, draft.sources ?? [], resolvedPlatform);

      res.json({ success: true, draftId, variantId, platform: resolvedPlatform, metadata });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/upload-research
  router.post(
    "/jobs/upload-research",
    researchUpload.single("file"),
    async (req: Request, res: Response, next: NextFunction) => {
      const file = req.file;
      try {
        if (!file) {
          res.status(400).json({ error: "file is required" });
          return;
        }

        const { draftId, styleType, platform, forceRedraft, enableWebGrounding, deliveryPreset } = req.body as { draftId?: string; styleType?: string; platform?: string; forceRedraft?: string; enableWebGrounding?: string; deliveryPreset?: string };
        if (draftId !== undefined && draftId !== "" && !isValidDraftId(draftId)) {
          res.status(400).json({ error: "invalid draft id" });
          return;
        }
        const wantsForceRedraft = forceRedraft === "true" || forceRedraft === "1";
        const wantsWebGrounding = enableWebGrounding === "true" || enableWebGrounding === "1";
        const existing = draftId ? deps.draftsDb.getDraft(draftId) : undefined;
        if (existing && existing.variants && Object.keys(existing.variants).length > 0 && !wantsForceRedraft) {
          res.json(existing);
          return;
        }

        // Extraction moved to pipeline/documentText so it can be tested against
        // a real document instead of only through a multipart upload.
        let researchText: string;
        try {
          researchText = await extractDocumentText(file.path);
        } catch (extractErr) {
          if (extractErr instanceof UnsupportedDocumentError || extractErr instanceof EmptyDocumentError) {
            res.status(400).json({ error: extractErr.message });
            return;
          }
          throw extractErr;
        }

        const resolvedStyle = resolveStyleType(styleType);
        const resolvedPlatform = resolvePlatform(platform);
        const resolvedDelivery = resolveDeliveryPreset(deliveryPreset);
        const newDraftId = mintDraftId(existing?.id ?? draftId);
        const { topic, variants, researchPack, grounded, groundingNote, groundingUnsupported, sources } = await researchThenGenerate(
          researcher, deps.scriptwriter, researchText, resolvedStyle, resolvedPlatform, newDraftId, wantsWebGrounding, resolvedDelivery
        );
        const validations = validateVariants(variants, resolvedStyle, resolvedPlatform);

        const draft = storeGeneratedDraft(deps.draftsDb, wantsForceRedraft ? existing : undefined, newDraftId, {
          topic, variants, researchPack, grounded, groundingNote, groundingUnsupported, sources, validations,
          styleType: resolvedStyle, platform: resolvedPlatform, deliveryPreset: resolvedDelivery,
        });
        res.json(draft);
      } catch (err) {
        logger.error({ err }, "Research upload failed");
        next(err);
      } finally {
        if (file) fs.unlink(file.path, () => {});
      }
    }
  );

  return router;
}
