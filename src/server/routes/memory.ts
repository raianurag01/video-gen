import { Router, Request, Response, NextFunction } from "express";
import { memoryDb } from "../../pipeline/agentMemory";

export function createMemoryRoutes(): Router {
  const router = Router();

  // GET /api/memory
  router.get("/", (_req: Request, res: Response, next: NextFunction) => {
    try {
      const entries = memoryDb.all()
        .filter((e) => e.status !== "rejected")
        .sort((a, b) => (a.status === b.status ? 0 : a.status === "active" ? -1 : 1) || (b.createdAt < a.createdAt ? -1 : 1))
        .map((e) => ({
          id: e.id,
          rule: e.rule,
          source: e.source,
          scope: e.scope,
          confidence: e.confidence,
          status: e.status,
          appliedCount: e.appliedCount,
          surfacedCount: e.surfacedCount,
          createdAt: e.createdAt,
        }));
      res.json({ entries });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/memory/:id/archive
  router.post("/:id/archive", (req: Request, res: Response, next: NextFunction) => {
    try {
      const archived = memoryDb.archive(String(req.params.id));
      if (!archived) {
        res.status(404).json({ error: "lesson not found" });
        return;
      }
      res.json({ success: true, id: archived.id, status: archived.status });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
