import { db, tx } from "../core/sqlite";
import type { Script } from "../agents/scriptWriter";
import type { CanvasSize, QualityPreset } from "./styleSpec";
import type { Platform } from "./platformSpec";
import { DESTINATIONS, type Destination } from "./destinationSpec";
import { draftDestination } from "./platformSpec";
import type { DisclosureDecisions } from "./disclosure";
import type { RenderQuality } from "./renderQuality";
import { destinationCapUsd, setDraftCapResolver } from "../core/budgetGuard";
import type { DeliveryPresetId } from "./deliverySpec";
import type { ImageSource } from "./imageSourcing";
import type { WhiteboardArtStyle } from "./artStyleSpec";


// Set up table structures for VideoJobs and ScriptDrafts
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
`);

export type StyleType = "presenter" | "whiteboard" | "typography" | "stock_footage" | "photo_story";
export type StylePlan = Record<string, unknown>;

export interface VisualConfig {
  styleType: StyleType;
  avatarId: string | null;
  themeColors: string[];
  platform?: Platform;
  /** Where the finished file goes. Falls back to the one `platform` implies. */
  destination?: Destination;
  artStyle?: WhiteboardArtStyle;
  /**
   * Which file this draft becomes. Chosen BEFORE the script is written, because
   * `audio: false` means no spoken lines get written at all — see deliverySpec.
   * Absent on every draft that predates the field, which resolves to the
   * narrated short those drafts already were.
   */
  deliveryPreset?: DeliveryPresetId;
  /**
   * Where a photo story's pictures come from. "mixed" is the default because a
   * real research document is rarely all one thing: the pilot gaming-cafe
   * document is roughly half stock-friendly and half abstract, and forcing
   * either source across the whole video gets one half wrong.
   */
  imageSource?: ImageSource;
}

const DEFAULT_VISUAL_CONFIG: VisualConfig = {
  styleType: "typography",
  avatarId: "avatarA",
  themeColors: ["#FFE31A", "#FFFFFF"],
  platform: "general",
  artStyle: "bold_marker",
  deliveryPreset: "short_video",
  imageSource: "mixed",
};

const LEGACY_STYLE_MAP: Record<string, StyleType> = {
  cinematic: "stock_footage",
  explainer: "typography",
  whiteboard: "whiteboard",
};

function migrateDraft(d: ScriptDraft): ScriptDraft {
  const vc = d.visualConfig ?? { ...DEFAULT_VISUAL_CONFIG };
  const styleType =
    // photo_story was missing here, so every photo-story draft silently read
    // back as typography and failed confirm-style with a typography error.
    (["presenter", "whiteboard", "typography", "stock_footage", "photo_story"] as string[]).includes(vc.styleType)
      ? vc.styleType
      : (LEGACY_STYLE_MAP[vc.styleType as string] ?? DEFAULT_VISUAL_CONFIG.styleType);
  return {
    ...d,
    visualConfig: { ...DEFAULT_VISUAL_CONFIG, ...vc, styleType },
    activeVariantId:
      d.activeVariantId && d.variants?.[d.activeVariantId]
        ? d.activeVariantId
        : Object.keys(d.variants ?? {})[0] ?? null,
    styleSetupComplete: d.styleSetupComplete ?? false,
    stylePlan: d.stylePlan ?? null,
    renderConfig: d.renderConfig ?? null,
    musicBrief: d.musicBrief ?? null,
    musicEnabled: d.musicEnabled ?? true,
    timeline: d.timeline ?? null,
    timelineHistory: d.timelineHistory ?? [],
  };
}

import type { ResearchPack } from "../agents/researcher/schemas";
import type { Timeline } from "./timeline";

export interface ScriptDraft {
  id: string;
  createdAt: string;
  topic: string;
  variants: Record<string, Script>;
  /** Which variant the user selected in the editor. Null falls back to insertion order. */
  activeVariantId: string | null;
  researchPack?: ResearchPack | null;
  /**
   * True when the script was written from a research pack that passed
   * verification; false when research failed and the script came from the raw
   * text. Absent on older drafts (see isGrounded in grounding.ts).
   */
  grounded?: boolean;
  /** Why `grounded` last changed: an edit that cleared it, or the re-check that restored it. */
  groundingNote?: string | null;
  /**
   * Set when no variant passes the length rule (H_DURATION): the reason voicing
   * is refused until a script is revised or regenerated. Null otherwise.
   */
  lengthBlocked?: string | null;
  /** How the last render actually came out: caption fit and the music outcome (renderQuality.ts). */
  renderQuality?: RenderQuality;
  /** The sentences the last grounding check found unsupported, for the dashboard badge. */
  groundingUnsupported?: Array<{ variantId?: string; sceneId: string | number; sentence: string; why: string }>;
  /** The AI / synthetic-content decision per destination; export needs one (disclosure.ts). */
  disclosures?: DisclosureDecisions;
  /** Web source URLs the research cited, for the published description. */
  sources?: string[];
  /**
   * "failed" is distinct from "idle" on purpose. Resetting a failed run to
   * "idle" is indistinguishable from one that never started, so the dashboard
   * polled a status that could never say no, waited out its own 60s limit, and
   * reported "connection timeout" for what was actually an ElevenLabs 401.
   */
  audioStatus: "idle" | "generating" | "ready" | "failed";
  /** Why the last voice run failed, verbatim. Null when it did not. */
  audioError?: string | null;
  audioPath: string | null;
  visualConfig: VisualConfig;
  renderStatus: "draft" | "ready_to_render" | "rendering" | "done" | "failed";
  renderError: string | null;
  voiceId: string | null;
  customVoiceId: string | null;
  styleSetupComplete: boolean;
  stylePlan: StylePlan | null;
  renderConfig: { size: CanvasSize; preset: QualityPreset } | null;
  musicBrief: string | null;
  /**
   * Music level in dB relative to the default bed. Negative is quieter.
   * Bounded rather than free, because a score loud enough to fight the voice is
   * never what anyone actually wanted.
   */
  musicGainDb?: number;
  /** Where every asset in this draft came from. Written at render time. */
  assetManifest?: unknown;
  musicEnabled: boolean;
  /** Explicit edit timeline. Null until the draft is compiled into one. */
  timeline: Timeline | null;
  /**
   * Bounded undo stack of prior timelines. Snapshots rather than an op log:
   * split/insert mint fresh ids, so replaying ops from a base would hand back a
   * timeline whose segment ids no longer match the ones the client and any
   * attached effects are holding.
   */
  timelineHistory: Timeline[];
}

/** Undo depth. Timelines are small JSON; this is bounded to keep the row sane. */
export const TIMELINE_HISTORY_LIMIT = 25;

// Single source of truth for "which script is this draft actually about".
// Every consumer (render, style, voice, patch) MUST go through these — reading
// Object.keys(draft.variants)[0] directly is what caused variant 2's audio to be
// rendered under variant 1's subtitles.
export function resolveActiveVariantKey(draft: ScriptDraft): string | undefined {
  const id = draft.activeVariantId;
  if (id && draft.variants[id]) return id;
  return Object.keys(draft.variants)[0];
}

export function getActiveVariant(draft: ScriptDraft): Script | undefined {
  const key = resolveActiveVariantKey(draft);
  return key ? draft.variants[key] : undefined;
}

export class DraftsDB {
  saveDraft(
    draft: Omit<ScriptDraft, "audioStatus" | "audioPath" | "visualConfig" | "renderStatus" | "renderError" | "voiceId" | "customVoiceId" | "styleSetupComplete" | "stylePlan" | "renderConfig" | "musicBrief" | "musicEnabled" | "timeline" | "timelineHistory"> &
      Partial<Pick<ScriptDraft, "audioStatus" | "audioPath" | "visualConfig" | "renderStatus" | "renderError" | "voiceId" | "customVoiceId" | "styleSetupComplete" | "stylePlan" | "renderConfig" | "musicBrief" | "musicEnabled" | "timeline" | "timelineHistory">>
  ): void {
    const fullDraft: ScriptDraft = {
      audioStatus: "idle",
      audioPath: null,
      visualConfig: { ...DEFAULT_VISUAL_CONFIG },
      renderStatus: "draft",
      renderError: null,
      voiceId: null,
      customVoiceId: null,
      styleSetupComplete: false,
      stylePlan: null,
      renderConfig: null,
      timeline: null,
      timelineHistory: [],
      musicBrief: null,
      musicEnabled: true,
      ...draft,
    };

    // Excludes the real columns rather than listing the JSON fields, for the
    // same reason as updateDraft: a listed blob silently drops new fields.
    const {
      id: _id, createdAt: _createdAt, topic: _topic,
      audioStatus: _audioStatus, audioPath: _audioPath,
      renderStatus: _renderStatus, renderError: _renderError,
      voiceId: _voiceId, customVoiceId: _customVoiceId,
      styleSetupComplete: _styleSetupComplete,
      ...rest
    } = fullDraft;
    const extra = {
      ...rest,
      activeVariantId: rest.activeVariantId ?? null,
      researchPack: rest.researchPack ?? null,
      timeline: rest.timeline ?? null,
      timelineHistory: rest.timelineHistory ?? [],
    };

    db.prepare(`
      INSERT INTO drafts (id, createdAt, topic, audioStatus, audioPath, renderStatus, renderError, voiceId, customVoiceId, styleSetupComplete, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fullDraft.id,
      fullDraft.createdAt,
      fullDraft.topic,
      fullDraft.audioStatus,
      fullDraft.audioPath,
      fullDraft.renderStatus,
      fullDraft.renderError,
      fullDraft.voiceId,
      fullDraft.customVoiceId,
      fullDraft.styleSetupComplete ? 1 : 0,
      JSON.stringify(extra)
    );
  }

  getDraft(id: string): ScriptDraft | undefined {
    try {
      const row = db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as any;
      if (!row) return undefined;
      const extra = JSON.parse(row.data);
      // Spread `extra` FIRST so any field stored in the JSON blob survives,
      // including ones added after this function was written. The real columns
      // below then take precedence, because they are the authoritative copy.
      const d: ScriptDraft = {
        ...(extra as Partial<ScriptDraft>),
        id: row.id,
        createdAt: row.createdAt,
        topic: row.topic,
        audioStatus: row.audioStatus,
        audioPath: row.audioPath,
        renderStatus: row.renderStatus,
        renderError: row.renderError,
        voiceId: row.voiceId,
        customVoiceId: row.customVoiceId,
        styleSetupComplete: row.styleSetupComplete === 1,
        visualConfig: extra.visualConfig,
        variants: extra.variants,
        activeVariantId: extra.activeVariantId ?? null,
        researchPack: extra.researchPack ?? null,
        stylePlan: extra.stylePlan,
        renderConfig: extra.renderConfig,
        musicBrief: extra.musicBrief,
        musicEnabled: extra.musicEnabled,
        timeline: extra.timeline ?? null,
        timelineHistory: extra.timelineHistory ?? [],
      };
      return migrateDraft(d);
    } catch {
      return undefined;
    }
  }

  /**
   * Read-modify-write on the `data` JSON blob, INSIDE a transaction.
   *
   * Without the transaction this is a lost-update race, and a live one: a
   * render writes progress while a timeline route writes segments, both read
   * the same row, and whichever writes second erases the other's field. It
   * presents to a user as "my edit vanished", which is the hardest kind of bug
   * to trace back to a database.
   */
  updateDraft(id: string, patch: Partial<Omit<ScriptDraft, "id" | "createdAt">>): ScriptDraft | undefined {
    try {
      return tx(() => this.updateDraftUnsafe(id, patch));
    } catch {
      return undefined;
    }
  }

  /**
   * Starts a voice job only if none is running: the status flip is one
   * conditional UPDATE, so two submits cannot both see "not generating" and
   * both bill the whole voiceover. Returns false when a job already holds it.
   */
  claimAudioJob(id: string, patch: Partial<Omit<ScriptDraft, "id" | "createdAt" | "audioStatus">> = {}): boolean {
    return tx(() => {
      const claimed = db.prepare(`
        UPDATE drafts SET audioStatus = 'generating'
        WHERE id = ? AND COALESCE(audioStatus, '') != 'generating'
      `).run(id).changes === 1;
      if (claimed) this.updateDraftUnsafe(id, { ...patch, audioStatus: "generating" });
      return claimed;
    });
  }

  private updateDraftUnsafe(id: string, patch: Partial<Omit<ScriptDraft, "id" | "createdAt">>): ScriptDraft | undefined {
    const existing = this.getDraft(id);
    if (!existing) return undefined;

    const merged = { ...existing, ...patch };

    // Everything that is NOT a real column goes into the JSON blob, derived by
    // exclusion rather than by an allowlist.
    //
    // It was an allowlist, and that silently lost data: adding a field to
    // ScriptDraft did nothing until someone also remembered to add it here, and
    // forgetting produced no error — the write simply dropped it. Three fields
    // were lost that way before this was found. Listing the COLUMNS instead
    // means a new field is persisted by default, which is the safe direction.
    const {
      id: _id, createdAt: _createdAt, topic: _topic,
      audioStatus: _audioStatus, audioPath: _audioPath,
      renderStatus: _renderStatus, renderError: _renderError,
      voiceId: _voiceId, customVoiceId: _customVoiceId,
      styleSetupComplete: _styleSetupComplete,
      ...extra
    } = merged;

    try {
      db.prepare(`
        UPDATE drafts SET
          topic = ?,
          audioStatus = ?,
          audioPath = ?,
          renderStatus = ?,
          renderError = ?,
          voiceId = ?,
          customVoiceId = ?,
          styleSetupComplete = ?,
          data = ?
        WHERE id = ?
      `).run(
        merged.topic,
        merged.audioStatus,
        merged.audioPath,
        merged.renderStatus,
        merged.renderError,
        merged.voiceId,
        merged.customVoiceId,
        merged.styleSetupComplete ? 1 : 0,
        JSON.stringify(extra),
        id
      );
      return migrateDraft(merged);
    } catch {
      return undefined;
    }
  }

  /**
   * Renders and voice generation run in memory, so a restart kills them while
   * their rows still say "rendering" / "generating". Left alone, the draft can
   * never be rendered again and eviction treats its output as live forever.
   * Call once at startup, before any work begins. Returns the rows changed.
   */
  failInterruptedWork(): { renders: number; audio: number } {
    return tx(() => {
      const renders = db.prepare(`
        UPDATE drafts SET renderStatus = 'failed', renderError = 'Interrupted by server restart'
        WHERE renderStatus = 'rendering'
      `).run().changes;
      const audio = db.prepare(`
        UPDATE drafts SET audioStatus = 'failed' WHERE audioStatus = 'generating'
      `).run().changes;
      return { renders, audio };
    });
  }
}

// A draft made for a destination spends under that destination's cap: a
// 10-minute long-form costs several shorts, and one default cap fits neither.
setDraftCapResolver((draftId) => {
  const row = db.prepare("SELECT data FROM drafts WHERE id = ?").get(draftId) as { data?: string } | undefined;
  if (!row) return undefined;
  const dest = draftDestination(JSON.parse(row.data || "{}").visualConfig);
  return dest ? destinationCapUsd(dest, DESTINATIONS[dest].maxSpendUsd) : undefined;
});
