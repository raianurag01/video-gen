import fs from "fs";
import path from "path";
import crypto from "crypto";
import Database from "better-sqlite3";
import { Type, type Schema } from "@google/genai";
import type { StyleType } from "./db";
import type { Platform } from "./platformSpec";
import { callGemini } from "../core/geminiRetry";
import { z } from "zod";
import { zodToGemini } from "../core/zodToGemini";
import { db as sharedDb } from "../core/sqlite";
import { logger } from "../core/logger";

/**
 * Where agent memory lives: the shared application database.
 *
 * AGENT_MEMORY_DB still overrides it, because the test suite once recorded
 * lessons into the REAL store, and those rows are injected verbatim into every
 * scriptWriter prompt. A test fixture reaching a production prompt is a worse
 * outcome than a failing test.
 */
function openMemoryDb(): Database.Database {
  if (!process.env.AGENT_MEMORY_DB) return sharedDb;
  const file = path.resolve(process.env.AGENT_MEMORY_DB);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return new Database(file);
}

const db = openMemoryDb();

// Set up table structure for memories
db.exec(`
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

/**
 * Memory used to live in src/test/app.db, a different file from everything
 * else. Copy those rows across once, the first time the shared store is empty,
 * so moving the path does not orphan what a running install already learned.
 */
function importLegacyMemories(): void {
  if (db !== sharedDb) return;
  const legacy = path.resolve(__dirname, "../../src/test/app.db");
  if (!fs.existsSync(legacy)) return;
  const { c } = db.prepare("SELECT count(*) AS c FROM memories").get() as { c: number };
  if (c > 0) return;
  db.prepare("ATTACH DATABASE ? AS legacy").run(legacy);
  try {
    const hasTable = db.prepare(
      "SELECT 1 FROM legacy.sqlite_master WHERE type = 'table' AND name = 'memories'"
    ).get();
    if (hasTable) db.exec("INSERT OR IGNORE INTO main.memories SELECT * FROM legacy.memories");
  } finally {
    db.exec("DETACH DATABASE legacy");
  }
}
importLegacyMemories();

export type MemorySource = "revise-script" | "patch-timeline" | "dev_note" | "explicit";
export type MemoryAgent = "scriptWriter" | "styleDirector" | "imageGen" | "musicComposer" | "videoRenderer" | "assetMatcher" | "publisher" | "momentExtractor";
export type MemorySpecificity = "general" | "narrow" | "one_off";
export type MemoryStatus = "active" | "archived" | "rejected";

export interface MemoryScope {
  styleTypes: StyleType[];
  frameworks: string[];
  platforms: Platform[];
  agents: MemoryAgent[];
}

export interface MemoryEntry {
  id: string;
  createdAt: string;
  source: MemorySource;
  provenance: { draftId?: string; variantId?: string; targetSceneId?: string };
  trigger: { feedbackText: string; beforeSnippet: string; afterSnippet: string };
  rule: string;
  scope: MemoryScope;
  confidence: number;
  specificity: MemorySpecificity;
  status: MemoryStatus;
  surfacedCount: number;
  appliedCount: number;
  lastSurfacedAt: string | null;
  schemaVersion: 1;
}

const WILDCARD_SCOPE: MemoryScope = { styleTypes: [], frameworks: [], platforms: [], agents: [] };

export class MemoryDB {
  all(): MemoryEntry[] {
    try {
      const rows = db.prepare("SELECT * FROM memories").all() as any[];
      return rows.map((r) => {
        const extra = JSON.parse(r.data);
        return {
          id: r.id,
          createdAt: r.createdAt,
          source: r.source as MemorySource,
          provenance: extra.provenance,
          trigger: extra.trigger,
          rule: r.rule,
          scope: extra.scope,
          confidence: r.confidence,
          specificity: r.specificity as MemorySpecificity,
          status: r.status as MemoryStatus,
          surfacedCount: r.surfacedCount,
          appliedCount: r.appliedCount,
          lastSurfacedAt: r.lastSurfacedAt || null,
          schemaVersion: r.schemaVersion as 1,
        };
      });
    } catch {
      return [];
    }
  }

  private findNearDuplicate(rule: string, entries: MemoryEntry[]): MemoryEntry | undefined {
    const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ");
    const target = norm(rule);
    return entries.find((e) => e.status === "active" && norm(e.rule) === target);
  }

  add(input: {
    source: MemorySource;
    provenance?: MemoryEntry["provenance"];
    trigger: MemoryEntry["trigger"];
    rule: string;
    scope?: Partial<MemoryScope>;
    confidence: number;
    specificity: MemorySpecificity;
  }): MemoryEntry {
    const entries = this.all();
    const dup = this.findNearDuplicate(input.rule, entries);
    if (dup) {
      dup.appliedCount += 1;
      dup.createdAt = new Date().toISOString();
      db.prepare(`
        UPDATE memories SET appliedCount = ?, createdAt = ? WHERE id = ?
      `).run(dup.appliedCount, dup.createdAt, dup.id);
      return dup;
    }

    const entry: MemoryEntry = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      source: input.source,
      provenance: input.provenance ?? {},
      trigger: input.trigger,
      rule: input.rule,
      scope: { ...WILDCARD_SCOPE, ...input.scope },
      confidence: input.confidence,
      specificity: input.specificity,
      status: "active",
      surfacedCount: 0,
      appliedCount: 0,
      lastSurfacedAt: null,
      schemaVersion: 1,
    };

    const extra = { provenance: entry.provenance, trigger: entry.trigger, scope: entry.scope };
    db.prepare(`
      INSERT INTO memories (id, createdAt, source, status, rule, confidence, specificity, surfacedCount, appliedCount, lastSurfacedAt, schemaVersion, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.createdAt,
      entry.source,
      entry.status,
      entry.rule,
      entry.confidence,
      entry.specificity,
      entry.surfacedCount,
      entry.appliedCount,
      entry.lastSurfacedAt,
      entry.schemaVersion,
      JSON.stringify(extra)
    );

    return entry;
  }

  addRejected(input: {
    source: MemorySource;
    provenance?: MemoryEntry["provenance"];
    trigger: MemoryEntry["trigger"];
    rule: string;
    confidence: number;
    specificity: MemorySpecificity;
  }): void {
    const entry: MemoryEntry = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      source: input.source,
      provenance: input.provenance ?? {},
      trigger: input.trigger,
      rule: input.rule,
      scope: { ...WILDCARD_SCOPE },
      confidence: input.confidence,
      specificity: input.specificity,
      status: "rejected",
      surfacedCount: 0,
      appliedCount: 0,
      lastSurfacedAt: null,
      schemaVersion: 1,
    };

    const extra = { provenance: entry.provenance, trigger: entry.trigger, scope: entry.scope };
    db.prepare(`
      INSERT INTO memories (id, createdAt, source, status, rule, confidence, specificity, surfacedCount, appliedCount, lastSurfacedAt, schemaVersion, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.createdAt,
      entry.source,
      entry.status,
      entry.rule,
      entry.confidence,
      entry.specificity,
      entry.surfacedCount,
      entry.appliedCount,
      entry.lastSurfacedAt,
      entry.schemaVersion,
      JSON.stringify(extra)
    );
  }

  archive(id: string): MemoryEntry | undefined {
    const entry = this.all().find((e) => e.id === id);
    if (!entry) return undefined;
    entry.status = "archived";
    db.prepare("UPDATE memories SET status = ? WHERE id = ?").run("archived", id);
    return entry;
  }

  markSurfaced(ids: string[]): void {
    if (!ids.length) return;
    const now = new Date().toISOString();
    const update = db.prepare("UPDATE memories SET surfacedCount = surfacedCount + 1, lastSurfacedAt = ? WHERE id = ?");
    db.transaction(() => {
      for (const id of ids) {
        update.run(now, id);
      }
    })();
  }
}

export const memoryDb = new MemoryDB();

// Distillation (Phase 1 capture, automatic path) ─────────────────────────

const DistillZodSchema = z.object({
  rule: z.string(),
  scopeStyles: z.array(z.string()),
  scopeAgents: z.array(z.string()),
  generalizable: z.boolean(),
  confidence: z.number(),
  specificity: z.enum(["general", "narrow", "one_off"]),
});

const DISTILL_SCHEMA = zodToGemini(DistillZodSchema);

interface DistillInput {
  styleType?: StyleType;
  framework?: string;
  platform?: Platform;
  feedbackText: string;
  before: string;
  after: string;
  source: MemorySource;
  provenance?: MemoryEntry["provenance"];
}

interface DistillResult {
  rule: string;
  scopeStyles: string[];
  scopeAgents: string[];
  generalizable: boolean;
  confidence: number;
  specificity: MemorySpecificity;
}

async function distillCorrection(input: DistillInput): Promise<DistillResult> {
  return callGemini<DistillResult>({
    agentName: "memory",
    action: "distill_correction",
    draftId: input.provenance?.draftId,
    responseSchema: DISTILL_SCHEMA,
    contents: `A user corrected AI-generated video content. Restate their correction as ONE general,
reusable rule that would help avoid the same problem in FUTURE, unrelated videos — not a rule about
this specific topic/wording.

Style: ${input.styleType ?? "unknown"}
Framework: ${input.framework ?? "unknown"}
Platform: ${input.platform ?? "unknown"}
User's correction/feedback: "${input.feedbackText}"

Before (what was wrong):
${input.before.slice(0, 1500)}

After (what the user wanted instead):
${input.after.slice(0, 1500)}

Rules:
- "rule" must be phrased as a durable instruction for a future AI content generator, not a
  description of what happened this one time (e.g. "keep the pencil/draw animation running for the
  full length of the scene, not a fixed short cap" — not "fixed the pencil for this honey video").
- "scopeStyles": which video styles this applies to (from: presenter, whiteboard, typography,
  stock_footage) — empty array if it applies to all styles.
- "scopeAgents": which part of the pipeline this is really about (from: scriptWriter,
  styleDirector, imageGen, musicComposer, videoRenderer, assetMatcher, publisher) — pick the ones
  actually responsible for the fix, empty array only if genuinely universal.
- "generalizable": false if this correction only makes sense for this specific topic, wording, or
  one-off request (e.g. "make the video about honey instead" is NOT generalizable).
- "confidence": 0-1, how confident you are this rule will help future videos.
- "specificity": "general" (broadly reusable), "narrow" (reusable but only in a specific
  situation), or "one_off" (topic/wording-specific, not reusable).`,
  }, DistillZodSchema);
}

export async function distillAndStore(input: DistillInput): Promise<void> {
  try {
    const result = await distillCorrection(input);
    const trigger = { feedbackText: input.feedbackText, beforeSnippet: input.before.slice(0, 300), afterSnippet: input.after.slice(0, 300) };
    if (result.generalizable && result.confidence >= 0.5 && result.specificity !== "one_off") {
      memoryDb.add({
        source: input.source,
        provenance: input.provenance,
        trigger,
        rule: result.rule,
        scope: { styleTypes: result.scopeStyles as StyleType[], agents: result.scopeAgents as MemoryAgent[] },
        confidence: result.confidence,
        specificity: result.specificity,
      });
    } else {
      memoryDb.addRejected({
        source: input.source,
        provenance: input.provenance,
        trigger,
        rule: result.rule,
        confidence: result.confidence,
        specificity: result.specificity,
      });
    }
  } catch (err) {
    logger.error({ error: (err as Error).message }, "Lesson distillation failed");
  }
}

export function recordLesson(input: {
  rule: string;
  feedbackText: string;
  scope?: Partial<MemoryScope>;
  confidence?: number;
  specificity?: MemorySpecificity;
}): MemoryEntry {
  return memoryDb.add({
    source: "dev_note",
    trigger: { feedbackText: input.feedbackText, beforeSnippet: "", afterSnippet: "" },
    rule: input.rule,
    scope: input.scope,
    confidence: input.confidence ?? 0.9,
    specificity: input.specificity ?? "general",
  });
}

const RECENCY_HALF_LIFE_DAYS = 60;

function recencyDecay(createdAt: string): number {
  const ageDays = (Date.now() - new Date(createdAt).getTime()) / (1000 * 60 * 60 * 24);
  return Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
}

export interface LessonFilter {
  styleType?: StyleType;
  framework?: string;
  platform?: Platform;
  agent: MemoryAgent;
}

export function getRelevantLessons(filter: LessonFilter, limit: number): string[] {
  const entries = memoryDb.all().filter((e) => {
    if (e.status !== "active") return false;
    if (e.scope.agents.length > 0 && !e.scope.agents.includes(filter.agent)) return false;
    if (e.scope.styleTypes.length > 0 && filter.styleType && !e.scope.styleTypes.includes(filter.styleType)) return false;
    if (e.scope.frameworks.length > 0 && filter.framework && !e.scope.frameworks.includes(filter.framework)) return false;
    if (e.scope.platforms.length > 0 && filter.platform && !e.scope.platforms.includes(filter.platform)) return false;
    return true;
  });

  const ranked = entries
    .map((e) => ({ e, score: e.confidence * recencyDecay(e.createdAt) * Math.log1p(e.appliedCount + 1) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  memoryDb.markSurfaced(ranked.map((r) => r.e.id));
  return ranked.map((r) => r.e.rule);
}

export function formatLessonsBlock(lessons: string[]): string {
  if (!lessons.length) return "";
  return `\nLessons from past corrections (apply where relevant; do not force):\n${lessons.map((l) => `- ${l}`).join("\n")}`;
}


/**
 * Records lessons, skipping any whose rule is already stored.
 *
 * recordLesson() inserts unconditionally, which is right for a human writing a
 * note and wrong for an automated pass: the same build runs again, distils the
 * same rule, and the table grows a duplicate every time. Since every agent
 * injects its top-ranked lessons into every prompt, duplicates do not just
 * waste rows — they crowd out other rules and get the same advice repeated
 * three times in one system prompt.
 *
 * Matching is on the rule TEXT, normalised for whitespace and case. Rule text
 * is generated from fixed templates, so exact-match dedupe is sufficient here;
 * two genuinely different rules will not collide.
 *
 * Returns the entries actually written.
 */
export function recordLessonsOnce(
  drafts: Array<{
    rule: string;
    feedbackText: string;
    agent: MemoryAgent;
    confidence?: number;
    specificity?: MemorySpecificity;
  }>
): MemoryEntry[] {
  if (drafts.length === 0) return [];

  const normalise = (r: string) => r.replace(/\s+/g, " ").trim().toLowerCase();
  const existing = new Set(memoryDb.all().map((e) => normalise(e.rule)));

  const written: MemoryEntry[] = [];
  for (const d of drafts) {
    const key = normalise(d.rule);
    if (existing.has(key)) continue;
    existing.add(key);
    written.push(
      recordLesson({
        rule: d.rule,
        feedbackText: d.feedbackText,
        scope: { agents: [d.agent] },
        confidence: d.confidence,
        specificity: d.specificity,
      })
    );
  }
  return written;
}
