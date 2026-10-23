import type express from "express";
import type { DraftsDB } from "../pipeline/db";
import { logger } from "../core/logger";
import { createAvatarsRoutes } from "./routes/avatars";
import { createTopicPipelineRoutes } from "./routes/topicPipeline";

/**
 * Parked features (presenter/lip-sync avatars, topic pipeline) stay in the tree
 * but are unmounted by default: their paid calls aren't all capped, and the
 * topic page renders stored text unescaped. ENABLE_PARKED_FEATURES=1 brings them back.
 */
export function mountParkedRoutes(app: express.Express, deps: { draftsDb: DraftsDB; outputBase: string }): boolean {
  if (process.env.ENABLE_PARKED_FEATURES !== "1") return false;
  logger.warn("ENABLE_PARKED_FEATURES=1: mounting parked avatar and topic-pipeline routes");
  app.use("/api/avatars", createAvatarsRoutes({ draftsDb: deps.draftsDb }));
  app.use("/api", createTopicPipelineRoutes({ outputBase: deps.outputBase }));
  return true;
}
