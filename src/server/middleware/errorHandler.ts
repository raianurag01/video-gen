import { Request, Response, NextFunction } from "express";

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
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const status = err instanceof AppError ? err.statusCode : 500;
  
  console.error(
    `[ERROR] ${err.message}\n`,
    err.stack?.split("\n").slice(0, 3).join("\n")
  );
  
  res.status(status).json({ error: err.message });
}
