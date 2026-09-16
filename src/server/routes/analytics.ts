import { Router, Request, Response, NextFunction } from "express";
import { financialAnalytics } from "../../core/financialAnalytics";
import { financialLedger } from "../../core/financialLedger";
import { pricingCatalog, ProviderRateConfig } from "../../core/pricingCatalog";
import { budgetGuard } from "../../core/budgetGuard";
import { validate } from "../middleware/validate";
import { Bodies } from "../schemas";

export function createAnalyticsRoutes(): Router {
  const router = Router();

  // GET /api/analytics/summary — Overall platform metrics, KPI totals, time series
  router.get("/summary", (_req: Request, res: Response, next: NextFunction) => {
    try {
      const summary = financialAnalytics.getSummary();
      res.json({ success: true, ...summary });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/analytics/draft/:draftId — Itemized financial breakdown & COGS for a specific draft
  router.get("/draft/:draftId", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const details = financialAnalytics.getDraftCostDetails(draftId);
      const budgetStatus = budgetGuard.evaluateBudget(draftId);
      res.json({ success: true, details, budgetStatus });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/analytics/ledger — Paginated transaction ledger with filters
  router.get("/ledger", (req: Request, res: Response, next: NextFunction) => {
    try {
      const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
      const offset = req.query.offset ? parseInt(String(req.query.offset), 10) : 0;
      const agentName = req.query.agentName ? String(req.query.agentName) : undefined;
      const provider = req.query.provider ? String(req.query.provider) : undefined;
      const draftId = req.query.draftId ? String(req.query.draftId) : undefined;
      const isRepairOnly = req.query.isRepair === 'true';
      const isUnregisteredOnly = req.query.isUnregistered === 'true';

      const result = financialLedger.getTransactions({
        limit,
        offset,
        agentName,
        provider,
        draftId,
        isRepairOnly,
        isUnregisteredOnly,
      });

      res.json({ success: true, ...result, limit, offset });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/analytics/unregistered — List of any detected future services that require rate card definitions
  router.get("/unregistered", (_req: Request, res: Response, next: NextFunction) => {
    try {
      const unregistered = financialAnalytics.getUnregisteredSummary();
      res.json({ success: true, count: unregistered.length, items: unregistered });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/analytics/pricing — Returns all pricing catalog rates
  router.get("/pricing", (_req: Request, res: Response, next: NextFunction) => {
    try {
      const rates = pricingCatalog.getAllRates();
      res.json({ success: true, rates });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/analytics/pricing/register — Endpoint to dynamically add or update provider unit pricing at runtime
  router.post("/pricing/register", validate(Bodies.registerPricing), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { provider, modelOrAction, unitType, pricePerUnitUsd, displayName, notes } = req.body as ProviderRateConfig;
      if (!provider || !modelOrAction || !unitType || pricePerUnitUsd === undefined) {
        res.status(400).json({ error: "Missing required fields: provider, modelOrAction, unitType, pricePerUnitUsd" });
        return;
      }

      const rateConfig: ProviderRateConfig = {
        provider: String(provider).trim(),
        modelOrAction: String(modelOrAction).trim(),
        unitType,
        pricePerUnitUsd: Number(pricePerUnitUsd),
        displayName: displayName ? String(displayName) : undefined,
        notes: notes ? String(notes) : undefined,
      };

      financialLedger.registerPricingRate(rateConfig);

      // Auto-recalculate any past unregistered transactions for this model
      const recalculatedCount = financialLedger.recalculateUnregistered(rateConfig.provider, rateConfig.modelOrAction);

      res.json({
        success: true,
        message: `Registered pricing for ${rateConfig.provider}:${rateConfig.modelOrAction}`,
        rateConfig,
        recalculatedTransactionsCount: recalculatedCount,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/analytics/pricing/recalculate — Retroactively recalculate unpriced transactions
  router.post("/pricing/recalculate", validate(Bodies.recalculatePricing), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { provider, modelOrAction } = req.body as { provider: string; modelOrAction: string };
      if (!provider || !modelOrAction) {
        res.status(400).json({ error: "provider and modelOrAction are required" });
        return;
      }

      const count = financialLedger.recalculateUnregistered(provider, modelOrAction);
      res.json({ success: true, updatedCount: count });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
