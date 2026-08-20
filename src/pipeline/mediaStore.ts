import path from "path";
import Database from "better-sqlite3";
import type { MediaInfo } from "../services/mediaProbe";
import type { Transcript } from "./transcript";

const DB_FILE = path.resolve(__dirname, "../../src/test/app.db");
const db = new Database(DB_FILE);

db.exec(`
  CREATE TABLE IF NOT EXISTS media_assets (
    id TEXT PRIMARY KEY,
    createdAt TEXT,
    originalName TEXT,
    srcPath TEXT,
    status TEXT,
    error TEXT,
    data TEXT
  );
`);

export type MediaStatus = "ingesting" | "ready" | "failed";

export interface MediaAsset {
  id: string;
  createdAt: string;
  originalName: string;
  /** Absolute path to the original upload. Never modified after ingest. */
  srcPath: string;
  status: MediaStatus;
  error: string | null;
  info: MediaInfo | null;
  proxyPath: string | null;
  thumbnailPaths: string[];
  /** Hard-cut timestamps from ffmpeg's scene-change score. */
  sceneChanges: number[];
  transcript: Transcript | null;
}

interface Row {
  id: string;
  createdAt: string;
  originalName: string;
  srcPath: string;
  status: string;
  error: string | null;
  data: string;
}

function toAsset(row: Row): MediaAsset {
  const extra = JSON.parse(row.data || "{}");
  return {
    id: row.id,
    createdAt: row.createdAt,
    originalName: row.originalName,
    srcPath: row.srcPath,
    status: row.status as MediaStatus,
    error: row.error,
    info: extra.info ?? null,
    proxyPath: extra.proxyPath ?? null,
    thumbnailPaths: extra.thumbnailPaths ?? [],
    sceneChanges: extra.sceneChanges ?? [],
    transcript: extra.transcript ?? null,
  };
}

export class MediaStore {
  save(asset: MediaAsset): void {
    db.prepare(`
      INSERT INTO media_assets (id, createdAt, originalName, srcPath, status, error, data)
      VALUES (@id, @createdAt, @originalName, @srcPath, @status, @error, @data)
      ON CONFLICT(id) DO UPDATE SET
        originalName = excluded.originalName,
        srcPath      = excluded.srcPath,
        status       = excluded.status,
        error        = excluded.error,
        data         = excluded.data
    `).run({
      id: asset.id,
      createdAt: asset.createdAt,
      originalName: asset.originalName,
      srcPath: asset.srcPath,
      status: asset.status,
      error: asset.error,
      data: JSON.stringify({
        info: asset.info,
        proxyPath: asset.proxyPath,
        thumbnailPaths: asset.thumbnailPaths,
        sceneChanges: asset.sceneChanges,
        transcript: asset.transcript,
      }),
    });
  }

  get(id: string): MediaAsset | undefined {
    const row = db.prepare("SELECT * FROM media_assets WHERE id = ?").get(id) as Row | undefined;
    return row ? toAsset(row) : undefined;
  }

  update(id: string, patch: Partial<Omit<MediaAsset, "id" | "createdAt">>): MediaAsset | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    const merged = { ...existing, ...patch };
    this.save(merged);
    return merged;
  }

  list(limit = 50): MediaAsset[] {
    const rows = db.prepare("SELECT * FROM media_assets ORDER BY createdAt DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map(toAsset);
  }

  delete(id: string): boolean {
    return db.prepare("DELETE FROM media_assets WHERE id = ?").run(id).changes > 0;
  }
}
