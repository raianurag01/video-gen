import { Request, Response, NextFunction } from "express";

/**
 * Basic API authentication middleware.
 * If API_SECRET is set in the environment, verifies the Authorization header
 * matches "Bearer <API_SECRET>". If not set, allows all requests (dev mode).
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const secret = process.env.API_SECRET;
  if (!secret) {
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || authHeader !== `Bearer ${secret}`) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}
