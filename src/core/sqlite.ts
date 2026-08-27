import path from "path";
import fs from "fs";
import Database from "better-sqlite3";
import type { Database as Db } from "better-sqlite3";

/**
 * The one connection to the application database.
 *
 * Seven modules used to call `new Database(...)` on the same file, each
 * re-deriving the path from its own `__dirname`. That is two bugs waiting:
 * concurrent writers with no WAL journal hit SQLITE_BUSY, and a module moved
 * one directory deeper silently opens a DIFFERENT file — a split-brain
 * database with no error to point at it.
 *
 * `VIDEO_GEN_DB` overrides the location (tests, alternate data dirs).
 */
const DB_FILE = process.env.VIDEO_GEN_DB
  ? path.resolve(process.env.VIDEO_GEN_DB)
  : path.resolve(__dirname, "../../data/app.db");

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

export const db: Db = new Database(DB_FILE);

// WAL lets readers run while a writer holds the file, which is the whole
// concurrency story here: a render writing progress while a route reads a
// draft. busy_timeout turns the remaining contention into a short wait rather
// than an immediate SQLITE_BUSY throw.
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");

export const dbFile = DB_FILE;

/** Runs `fn` inside a transaction. Use for every read-modify-write. */
export function tx<T>(fn: () => T): T {
  return db.transaction(fn)();
}
