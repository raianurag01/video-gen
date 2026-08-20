import pino from "pino";

const isDev = process.env.NODE_ENV !== "production";

/**
 * Root structured logger for the Video Gen application.
 * In dev mode, uses pino-pretty for human-readable output.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  ...(isDev && {
    transport: {
      target: "pino-pretty",
      options: { colorize: true, translateTime: "HH:MM:ss", ignore: "pid,hostname" },
    },
  }),
});

/**
 * Creates a child logger pre-bound with a jobId for correlated log entries.
 */
export function jobLogger(jobId: string) {
  return logger.child({ jobId: jobId.slice(0, 8) });
}
