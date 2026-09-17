import pino from "pino";

const isDev = process.env.NODE_ENV !== "production";

// pino-pretty is a devDependency. A production install (`npm ci --omit=dev`)
// started without NODE_ENV=production would otherwise crash on the first log
// line, so fall back to plain JSON when it is not installed.
function hasPrettyTransport(): boolean {
  try {
    require.resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
}

/**
 * Root structured logger for the Video Gen application.
 * In dev mode, uses pino-pretty for human-readable output when it is installed.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  ...(isDev && hasPrettyTransport() && {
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
