import crypto from "crypto";
import { Request, Response, NextFunction } from "express";

export const AUTH_COOKIE = "vg_token";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/**
 * Refuses a configuration that would put paid API calls on the network with no
 * password. Without a secret the server may only listen on this machine.
 */
export function assertSafeBinding(host: string, secret: string | undefined): void {
  if (!secret && !isLoopbackHost(host)) {
    throw new Error(
      `Refusing to listen on ${host} without API_SECRET: anyone on the network could spend your API credits. ` +
      `Set API_SECRET in .env, or leave HOST unset to listen on 127.0.0.1 only.`
    );
  }
}

/** Constant-time comparison. Hashing first makes the lengths equal. */
export function tokenMatches(given: string | undefined, secret: string): boolean {
  if (!given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

function cookieToken(req: Request): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === AUTH_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function bearerToken(req: Request): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith("Bearer ") ? h.slice(7) : undefined;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * A browser sends Origin on every cross-origin POST (and "null" from sandboxed
 * frames and file: pages). No Origin means a non-browser client such as curl or
 * the MCP server, which a web page cannot impersonate.
 */
export function isCrossOriginWrite(req: Request): boolean {
  if (SAFE_METHODS.has(req.method)) return false;
  if (req.headers["sec-fetch-site"] === "cross-site") return true;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true; // "null" or garbage
  }
}

/**
 * With API_SECRET set, a request needs `Authorization: Bearer <secret>` or the
 * login cookie. The cookie exists because <video src> and <img src> cannot send
 * a header, and the dashboard loads rendered media that way.
 *
 * Without a secret the server is bound to loopback (see assertSafeBinding), and
 * the Host check stops a web page from reaching it through DNS rebinding. Loopback
 * alone doesn't stop a page in the owner's browser from submitting a form to it,
 * so a state-changing request from another origin is refused too.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const secret = process.env.API_SECRET;
  if (!secret) {
    const host = (req.hostname ?? "").replace(/^\[|\]$/g, "");
    if (!isLoopbackHost(host)) {
      res.status(403).json({ error: "Forbidden host" });
      return;
    }
    if (isCrossOriginWrite(req)) {
      res.status(403).json({ error: "Cross-origin request refused" });
      return;
    }
    next();
    return;
  }

  if (tokenMatches(bearerToken(req), secret) || tokenMatches(cookieToken(req), secret)) {
    next();
    return;
  }
  res.status(401).json({ error: "Unauthorized" });
}

/**
 * GET /login?token=<secret> sets the cookie once, then redirects to the
 * dashboard. The token is never echoed back.
 */
export function loginHandler(req: Request, res: Response): void {
  const secret = process.env.API_SECRET;
  if (!secret) {
    res.redirect("/dashboard.html");
    return;
  }
  const token = String(req.query["token"] ?? "");
  if (!tokenMatches(token, secret)) {
    res.status(401).send("Wrong token");
    return;
  }
  res.cookie(AUTH_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: req.secure,
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
  res.redirect("/dashboard.html");
}
