import { Request, Response, NextFunction } from "express";
import { logger } from "../../core/logger";

/**
 * Custom application error that carries an HTTP status code.
 */
export class AppError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

/**
 * Centralized Express error-handling middleware.
 * Catches all errors thrown in route handlers, logs them, and returns
 * a structured JSON response with the appropriate status code.
 */
export function errorHandler(
  err: Error & { status?: number; statusCode?: number },
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  // Express's own errors (an oversized or malformed body) carry a 4xx status;
  // reporting those as 500 blames the server for a bad request.
  const carried = err.statusCode ?? err.status;
  const status = err instanceof AppError
    ? err.statusCode
    : carried && carried >= 400 && carried < 500 ? carried : 500;

  if (status >= 500) {
    logger.error({ err, method: req.method, path: req.path }, "Request failed");
  } else {
    logger.warn({ status, method: req.method, path: req.path, error: err.message }, "Request rejected");
  }

  res.status(status).json({ error: err.message });
}
