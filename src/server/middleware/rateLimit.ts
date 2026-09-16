import type { Request, Response, NextFunction } from "express";

/**
 * Per-client cap on requests that change state or spend money.
 *
 * Reads are exempt: the dashboard polls render status every few seconds. The
 * point is a runaway client (a retry loop, a stuck button) hammering paid
 * routes, not ordinary use, so the default is generous.
 */
export function rateLimitWrites(opts: { perMinute?: number } = {}) {
  const limit = opts.perMinute ?? parseInt(process.env.RATE_LIMIT_PER_MIN ?? "120", 10);
  const windows = new Map<string, { start: number; count: number }>();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      next();
      return;
    }
    const now = Date.now();
    const key = req.ip ?? "unknown";
    let w = windows.get(key);
    if (!w || now - w.start >= 60_000) {
      w = { start: now, count: 0 };
      windows.set(key, w);
      // Forget idle clients so the map cannot grow without bound.
      if (windows.size > 1_000) {
        for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
      }
    }
    w.count++;
    if (w.count > limit) {
      res.setHeader("Retry-After", String(Math.ceil((w.start + 60_000 - now) / 1000)));
      res.status(429).json({ error: "Too many requests" });
      return;
    }
    next();
  };
}
