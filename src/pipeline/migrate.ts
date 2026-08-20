import fs from "fs";
import path from "path";
import Database from "better-sqlite3";

const DB_FILE = path.resolve(__dirname, "../../src/test/app.db");
const DRAFTS_JSON = path.resolve(__dirname, "../../src/test/drafts.json");
const JOBS_JSON = path.resolve(__dirname, "../../src/test/db.json");
const MEMORY_JSON = path.resolve(__dirname, "../../src/test/agentMemory.json");

// Connect to SQLite
const db = new Database(DB_FILE);

// Set up table structures (in case they don't exist yet)
db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    topic TEXT,
    status TEXT,
    progress TEXT,
    outputPath TEXT,
    error TEXT,
    publishedMetadata TEXT
  );

  CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    createdAt TEXT,
    topic TEXT,
    audioStatus TEXT,
    audioPath TEXT,
    renderStatus TEXT,
    renderError TEXT,
    voiceId TEXT,
    customVoiceId TEXT,
    styleSetupComplete INTEGER,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    createdAt TEXT,
    source TEXT,
    status TEXT,
    rule TEXT,
    confidence REAL,
    specificity TEXT,
    surfacedCount INTEGER,
    appliedCount INTEGER,
    lastSurfacedAt TEXT,
    schemaVersion INTEGER,
    data TEXT
  );
`);

function migrateDrafts() {
  if (!fs.existsSync(DRAFTS_JSON)) {
    console.log("No drafts.json found, skipping drafts migration.");
    return;
  }

  try {
    const raw = fs.readFileSync(DRAFTS_JSON, "utf8");
    const drafts = JSON.parse(raw) as any[];
    console.log(`Found ${drafts.length} drafts in drafts.json. Migrating...`);

    const insert = db.prepare(`
      INSERT OR IGNORE INTO drafts (id, createdAt, topic, audioStatus, audioPath, renderStatus, renderError, voiceId, customVoiceId, styleSetupComplete, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    db.transaction(() => {
      for (const d of drafts) {
        const extra = {
          visualConfig: d.visualConfig,
          variants: d.variants,
          stylePlan: d.stylePlan,
          renderConfig: d.renderConfig,
          musicBrief: d.musicBrief,
          musicEnabled: d.musicEnabled ?? true,
        };

        const res = insert.run(
          d.id,
          d.createdAt,
          d.topic,
          d.audioStatus || "idle",
          d.audioPath || null,
          d.renderStatus || "draft",
          d.renderError || null,
          d.voiceId || null,
          d.customVoiceId || null,
          d.styleSetupComplete ? 1 : 0,
          JSON.stringify(extra)
        );
        if (res.changes > 0) count++;
      }
    })();

    console.log(`Successfully migrated ${count} new drafts to SQLite.`);
  } catch (err) {
    console.error("Drafts migration failed:", err);
  }
}

function migrateJobs() {
  if (!fs.existsSync(JOBS_JSON)) {
    console.log("No db.json (jobs) found, skipping jobs migration.");
    return;
  }

  try {
    const raw = fs.readFileSync(JOBS_JSON, "utf8");
    const jobs = JSON.parse(raw) as any[];
    console.log(`Found ${jobs.length} jobs in db.json. Migrating...`);

    const insert = db.prepare(`
      INSERT OR IGNORE INTO jobs (id, topic, status, progress, outputPath, error, publishedMetadata)
      VALUES (@id, @topic, @status, @progress, @outputPath, @error, @publishedMetadata)
    `);

    let count = 0;
    db.transaction(() => {
      for (const j of jobs) {
        const res = insert.run({
          id: j.id,
          topic: j.topic,
          status: j.status,
          progress: j.progress,
          outputPath: j.outputPath || null,
          error: j.error || null,
          publishedMetadata: j.publishedMetadata ? JSON.stringify(j.publishedMetadata) : null,
        });
        if (res.changes > 0) count++;
      }
    })();

    console.log(`Successfully migrated ${count} new jobs to SQLite.`);
  } catch (err) {
    console.error("Jobs migration failed:", err);
  }
}

function migrateMemories() {
  if (!fs.existsSync(MEMORY_JSON)) {
    console.log("No agentMemory.json found, skipping memories migration.");
    return;
  }

  try {
    const raw = fs.readFileSync(MEMORY_JSON, "utf8");
    const memories = JSON.parse(raw) as any[];
    console.log(`Found ${memories.length} memories in agentMemory.json. Migrating...`);

    const insert = db.prepare(`
      INSERT OR IGNORE INTO memories (id, createdAt, source, status, rule, confidence, specificity, surfacedCount, appliedCount, lastSurfacedAt, schemaVersion, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let count = 0;
    db.transaction(() => {
      for (const m of memories) {
        const extra = {
          provenance: m.provenance ?? {},
          trigger: m.trigger ?? { feedbackText: "", beforeSnippet: "", afterSnippet: "" },
          scope: m.scope ?? { styleTypes: [], frameworks: [], platforms: [], agents: [] },
        };

        const res = insert.run(
          m.id,
          m.createdAt,
          m.source,
          m.status,
          m.rule,
          m.confidence ?? 1.0,
          m.specificity ?? "general",
          m.surfacedCount ?? 0,
          m.appliedCount ?? 0,
          m.lastSurfacedAt || null,
          m.schemaVersion ?? 1,
          JSON.stringify(extra)
        );
        if (res.changes > 0) count++;
      }
    })();

    console.log(`Successfully migrated ${count} new memories to SQLite.`);
  } catch (err) {
    console.error("Memories migration failed:", err);
  }
}

function main() {
  console.log("Starting SQLite database migration...");
  migrateDrafts();
  migrateJobs();
  migrateMemories();
  console.log("Database migration complete.");
  db.close();
}

main();
