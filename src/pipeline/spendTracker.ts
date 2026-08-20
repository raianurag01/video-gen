import Database from "better-sqlite3";
import path from "path";
import { logger } from "../core/logger";

const DB_FILE = path.resolve(__dirname, "../../src/test/app.db");

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS firefly_spend (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jobId TEXT NOT NULL,
    credits INTEGER NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

function openDb(file: string): Database.Database {
  const conn = new Database(file);
  conn.exec(SCHEMA);
  return conn;
}

const db = openDb(DB_FILE);

/**
 * Tracks Firefly API credit usage per-job and per-day.
 * Enforces configurable caps to prevent runaway spend.
 */
export class SpendTracker {
  private maxPerJob: number;
  private maxPerDay: number;
  private conn: Database.Database;

  /**
   * `dbFile` exists so tests can run against a throwaway database. Without it
   * the suite wrote spend rows into the real one, they accumulated across runs,
   * and once the day total crossed the cap the tests began failing on a healthy
   * codebase — a suite that poisons itself after N runs.
   */
  constructor(opts: { dbFile?: string } = {}) {
    this.maxPerJob = parseInt(process.env.FIREFLY_MAX_CREDITS_PER_JOB ?? "30", 10);
    this.maxPerDay = parseInt(process.env.FIREFLY_MAX_CREDITS_PER_DAY ?? "500", 10);
    this.conn = opts.dbFile ? openDb(opts.dbFile) : db;
  }

  /** Check if spending `credits` more for this job would exceed caps. */
  canSpend(jobId: string, credits: number): boolean {
    const jobSpent = this.getJobSpend(jobId);
    if (jobSpent + credits > this.maxPerJob) {
      logger.warn({ jobId: jobId.slice(0, 8), jobSpent, maxPerJob: this.maxPerJob }, "Per-job Firefly spend cap reached");
      return false;
    }

    const daySpent = this.getDaySpend();
    if (daySpent + credits > this.maxPerDay) {
      logger.warn({ daySpent, maxPerDay: this.maxPerDay }, "Daily Firefly spend cap reached");
      return false;
    }

    return true;
  }

  /** Record credits spent after a successful API call. */
  recordSpend(jobId: string, credits: number): void {
    this.conn.prepare("INSERT INTO firefly_spend (jobId, credits) VALUES (?, ?)").run(jobId, credits);
    logger.info({ jobId: jobId.slice(0, 8), credits }, "Firefly credits recorded");
  }

  /** Total credits spent for a specific job. */
  getJobSpend(jobId: string): number {
    const row = this.conn.prepare("SELECT COALESCE(SUM(credits), 0) as total FROM firefly_spend WHERE jobId = ?").get(jobId) as any;
    return row?.total ?? 0;
  }

  /** Total credits spent today (UTC). */
  getDaySpend(): number {
    const row = this.conn.prepare(
      "SELECT COALESCE(SUM(credits), 0) as total FROM firefly_spend WHERE date(createdAt) = date('now')"
    ).get() as any;
    return row?.total ?? 0;
  }
}
