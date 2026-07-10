import fs from "fs";
import path from "path";
import type { VideoJob } from "./queue";
import type { Script } from "../agents/scriptWriter";

const DB_PATH = path.resolve(__dirname, "../../src/test/db.json");
const DRAFTS_PATH = path.resolve(__dirname, "../../src/test/drafts.json");

export interface VisualConfig {
  styleType: "whiteboard" | "explainer" | "cinematic";
  avatarId: string | null;
  themeColors: string[];
}

const DEFAULT_VISUAL_CONFIG: VisualConfig = {
  styleType: "cinematic",
  avatarId: "avatarA",
  themeColors: ["#FFE31A", "#FFFFFF"],
};

export interface ScriptDraft {
  id: string;
  createdAt: string;
  topic: string;
  variants: Record<string, Script>;
  audioStatus: "idle" | "generating" | "ready";
  audioPath: string | null;
  visualConfig: VisualConfig;
  renderStatus: "draft" | "ready_to_render" | "rendering" | "done" | "failed";
  renderError: string | null;
  voiceId: string | null;
  customVoiceId: string | null;
}

export class LocalDB {
  private filePath: string;

  constructor(filePath: string = DB_PATH) {
    this.filePath = filePath;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.filePath)) fs.writeFileSync(this.filePath, "[]", "utf8");
  }

  read(): VideoJob[] {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8")) as VideoJob[];
    } catch {
      return [];
    }
  }

  write(jobs: VideoJob[]): void {
    fs.writeFileSync(this.filePath, JSON.stringify(jobs, null, 2), "utf8");
  }
}

export class DraftsDB {
  private filePath: string;

  constructor(filePath: string = DRAFTS_PATH) {
    this.filePath = filePath;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.filePath)) fs.writeFileSync(this.filePath, "[]", "utf8");
  }

  private read(): ScriptDraft[] {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8")) as ScriptDraft[];
    } catch {
      return [];
    }
  }

  saveDraft(
    draft: Omit<ScriptDraft, "audioStatus" | "audioPath" | "visualConfig" | "renderStatus" | "renderError" | "voiceId" | "customVoiceId"> &
      Partial<Pick<ScriptDraft, "audioStatus" | "audioPath" | "visualConfig" | "renderStatus" | "renderError" | "voiceId" | "customVoiceId">>
  ): void {
    const drafts = this.read();
    drafts.push({
      audioStatus: "idle",
      audioPath: null,
      visualConfig: { ...DEFAULT_VISUAL_CONFIG },
      renderStatus: "draft",
      renderError: null,
      voiceId: null,
      customVoiceId: null,
      ...draft,
    });
    fs.writeFileSync(this.filePath, JSON.stringify(drafts, null, 2), "utf8");
  }

  getDraft(id: string): ScriptDraft | undefined {
    return this.read().find((d) => d.id === id);
  }

  updateDraft(id: string, patch: Partial<Omit<ScriptDraft, "id" | "createdAt">>): ScriptDraft | undefined {
    const drafts = this.read();
    const idx = drafts.findIndex((d) => d.id === id);
    if (idx === -1) return undefined;
    drafts[idx] = { ...drafts[idx], ...patch };
    fs.writeFileSync(this.filePath, JSON.stringify(drafts, null, 2), "utf8");
    return drafts[idx];
  }
}
