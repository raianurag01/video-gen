import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import { DraftsDB, ScriptDraft, StyleType, getActiveVariant } from "../../pipeline/db";
import { StyleDirectorAgent } from "../../agents/styleDirector";
import {
  getStyleSpec,
  resolveStyleType,
  assertNarratorModeMatches,
} from "../../pipeline/styleSpec";
import { PLATFORM_SPECS } from "../../pipeline/platformSpec";
import { resolveArtStyle } from "../../pipeline/artStyleSpec";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";

interface RouteDependencies {
  draftsDb: DraftsDB;
  styleDirector: StyleDirectorAgent;
  outputBase: string;
}

function draftScriptMismatch(draft: ScriptDraft): boolean {
  const activeScript = getActiveVariant(draft);
  if (!activeScript) return false;
  return !assertNarratorModeMatches(draft.visualConfig.styleType, activeScript.scenes).ok;
}

export function createStyleRoutes(deps: RouteDependencies): Router {
  const router = Router();

  // POST /api/jobs/configure-visuals — step 3: configure chosen style + art style
  router.post("/jobs/configure-visuals", validate(Bodies.configureVisuals), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId, styleType, avatarId, themeColors, artStyle } = req.body as {
        draftId?: string;
        styleType?: string;
        avatarId?: string | null;
        themeColors?: string[];
        artStyle?: string;
      };

      if (!draftId || !styleType || !Array.isArray(themeColors)) {
        res.status(400).json({ error: "draftId, styleType, and themeColors are required" });
        return;
      }

      const resolved = resolveStyleType(styleType);
      if (resolved !== styleType) {
        res.status(400).json({ error: `styleType must be one of: presenter, whiteboard, typography, stock_footage` });
        return;
      }

      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) {
        res.status(404).json({ error: "draft not found" });
        return;
      }

      const styleChanged = draft.visualConfig.styleType !== resolved;
      if (styleChanged) {
        const outputDir = path.resolve(deps.outputBase, draftId);
        try { fs.rmSync(path.join(outputDir, "final_render.mp4"), { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(path.join(outputDir, "scenes"), { recursive: true, force: true }); } catch { /* ignore */ }
      }

      const updated = deps.draftsDb.updateDraft(draftId, {
        visualConfig: {
          ...draft.visualConfig,
          styleType: resolved,
          avatarId: avatarId ?? null,
          themeColors,
          artStyle: resolveArtStyle(artStyle ?? draft.visualConfig.artStyle),
        },
        stylePlan: null,
        styleSetupComplete: false,
        renderStatus: "draft",
        renderError: null,
      });

      if (!updated) {
        res.status(500).json({ error: "failed to persist visual config" });
        return;
      }

      res.json({
        success: true,
        message: "Style selected",
        styleType: resolved,
        status: "draft",
        scriptMismatch: draftScriptMismatch(updated),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/recommend-style-from-topic — step 1: suggest style before script exists
  router.post("/jobs/recommend-style-from-topic", validate(Bodies.recommendFromTopic), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { researchText } = req.body as { researchText?: string };
      if (!researchText || !researchText.trim()) {
        res.status(400).json({ error: "researchText is required" });
        return;
      }
      const rec = await deps.styleDirector.recommendStyleFromResearch(researchText);
      res.json(rec);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/recommend-style — step 3: agent suggests a style for a draft
  router.post("/jobs/recommend-style", validate(Bodies.draftOnly), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId } = req.body as { draftId?: string };
      if (!draftId) { res.status(400).json({ error: "draftId is required" }); return; }
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const variant = getActiveVariant(draft);
      if (!variant) { res.status(400).json({ error: "draft has no script variant" }); return; }
      const rec = await deps.styleDirector.recommendStyle(draft.topic, variant, draftId);
      res.json(rec);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/generate-style-plan — step 4 load: preview plan for chosen style
  router.post("/jobs/generate-style-plan", validate(Bodies.draftOnly), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId } = req.body as { draftId?: string };
      if (!draftId) { res.status(400).json({ error: "draftId is required" }); return; }
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const variant = getActiveVariant(draft);
      if (!variant) { res.status(400).json({ error: "draft has no script variant" }); return; }

      const styleType = draft.visualConfig.styleType;
      let plan: Record<string, unknown>;
      if (styleType === "whiteboard") {
        plan = (await deps.styleDirector.buildWhiteboardPlan(variant, draft.visualConfig.artStyle, draftId)) as unknown as Record<string, unknown>;
      } else if (styleType === "typography") {
        plan = deps.styleDirector.buildTypographyPlan(variant) as unknown as Record<string, unknown>;
      } else if (styleType === "stock_footage") {
        plan = (await deps.styleDirector.buildStockKeywords(variant, draftId)) as unknown as Record<string, unknown>;
      } else {
        plan = { styleId: "presenter", requiresSelection: true };
      }

      deps.draftsDb.updateDraft(draftId, { stylePlan: plan });
      res.json({ styleType, plan });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/jobs/confirm-style — step 4 confirm: lock style plan, ready to render
  router.post("/jobs/confirm-style", validate(Bodies.confirmStyle), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { draftId, plan } = req.body as { draftId?: string; plan?: Record<string, unknown> };
      if (!draftId) { res.status(400).json({ error: "draftId is required" }); return; }
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }

      const styleType = draft.visualConfig.styleType;
      const finalPlan = plan ?? draft.stylePlan ?? {};

      const activeScript = getActiveVariant(draft);
      if (activeScript) {
        const check = assertNarratorModeMatches(styleType, activeScript.scenes);
        if (!check.ok) {
          res.status(400).json({
            error: `Script is ${check.actual}-narrator but ${getStyleSpec(styleType).label} needs ${check.expected}-narrator. Re-draft the script for this style before confirming.`,
          });
          return;
        }
      }

      const { valid, error } = getStyleSpec(styleType).validatePlan(finalPlan);
      if (!valid) {
        res.status(400).json({ error });
        return;
      }

      const updated = deps.draftsDb.updateDraft(draftId, {
        stylePlan: finalPlan,
        styleSetupComplete: true,
        renderStatus: "ready_to_render",
        renderError: null,
      });
      if (!updated) { res.status(500).json({ error: "failed to persist style plan" }); return; }
      res.json({ success: true, status: "ready_to_render", styleType });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/style-specs
  router.get("/style-specs", (_req: Request, res: Response, next: NextFunction) => {
    try {
      const out: Record<string, unknown> = {};
      (["presenter", "whiteboard", "typography", "stock_footage"] as StyleType[]).forEach((id) => {
        const spec = getStyleSpec(id);
        out[id] = {
          label: spec.label,
          narratorMode: spec.narratorMode,
          allowedCanvasSizes: spec.allowedCanvasSizes,
          allowedQualityPresets: spec.allowedQualityPresets,
          needsVoiceCloning: spec.needsVoiceCloning,
          supportsLipSync: spec.supportsLipSync,
        };
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/platform-specs
  router.get("/platform-specs", (_req: Request, res: Response, next: NextFunction) => {
    try {
      const out: Record<string, unknown> = {};
      Object.values(PLATFORM_SPECS).forEach((spec) => {
        out[spec.id] = { label: spec.label, targetDurationRange: spec.targetDurationRange };
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
