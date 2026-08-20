import { z, ZodSchema } from "zod";
import { Request, Response, NextFunction } from "express";

/**
 * Express middleware factory: validates req.body against a Zod schema.
 * Returns 400 with structured errors if validation fails; otherwise
 * replaces req.body with the parsed (and typed) result and calls next().
 *
 * Usage:
 *   const Body = z.object({ draftId: z.string() });
 *   app.post("/api/foo", validate(Body), (req, res) => { ... });
 */
export function validate<T extends ZodSchema>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({
        error: "Validation failed",
        details: result.error.flatten(),
      });
      return;
    }
    req.body = result.data;
    next();
  };
}
