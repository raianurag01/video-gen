import { DraftsDB, getActiveVariant } from "./db";
import type { Segment, Timeline } from "./timeline";

/**
 * Compiles a draft's script into a timeline — the bridge from the old implicit
 * model (variant.scenes[], concatenated in order) to the explicit one. Each
 * scene becomes a generated segment whose duration is the gap to the next
 * scene's timestamp, matching how draftScenesToRendererScenes already derives
 * per-scene durations for the renderer.
 */
export function compileTimelineFromDraft(draftsDb: DraftsDB, draftId: string): Timeline | null {
  const draft = draftsDb.getDraft(draftId);
  if (!draft) return null;
  const variant = getActiveVariant(draft);
  if (!variant) return null;

  const stage = draft.visualConfig.styleType === "stock_footage" ? "index.html"
    : draft.visualConfig.styleType === "whiteboard" ? "whiteboard.html"
    : "typography.html";

  const segments: Segment[] = variant.scenes.map((s, idx) => {
    const next = variant.scenes[idx + 1];
    const end = next ? next.visual.timestamp : variant.meta.totalSeconds;
    return {
      kind: "generated",
      id: `scene_${s.sceneId}`,
      sceneId: s.sceneId,
      stage,
      durationSeconds: Math.max(0.5, end - s.visual.timestamp),
      audioOffset: 0,
    };
  });

  return { version: 1, segments, effects: [], transitions: [] };
}
