import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { DraftsDB, TIMELINE_HISTORY_LIMIT, getActiveVariant, type ScriptDraft } from "../../pipeline/db";
import {
  analyzeRhythm,
  planRhythmFixes,
  planRangeRemoval,
  describeTimeline,
} from "../../pipeline/editPasses";
import fs from "fs";
import path from "path";
import type { Platform } from "../../pipeline/platformSpec";
import { getDeliveryTarget } from "../../pipeline/deliverySpec";
import { resolveImageSource } from "../../pipeline/imageSourcing";
import { buildPhotoStoryForDraft, type SceneBrief } from "../../services/photoStoryBuilder";
import { sceneKeyword } from "../../pipeline/photoStory";
import { critiqueVideo, subjectOnly, type ShotContext } from "../../agents/videoCritic";
import { planRepairs, summarise, type RepairAction } from "../../pipeline/critique";
import { distillBuildLessons } from "../../pipeline/lessons";
import { recordLessonsOnce } from "../../pipeline/agentMemory";
import { spend, ESTIMATE } from "../../core/budgetGuard";
import { segmentDuration, type ImageSegment } from "../../pipeline/timeline";
import { validate } from "../middleware/validate";
import { Bodies, draftIdParam } from "../schemas";
import {
  applyOps,
  insertAtOps,
  timelineDuration,
  TimelineOpError,
  OpSchema,
  SegmentSchema,
  EMPTY_TIMELINE,
  type Op,
  type Segment,
  type Timeline,
} from "../../pipeline/timeline";

interface RouteDependencies {
  draftsDb: DraftsDB;
  outputBase: string;
}

const OpsBody = z.object({ ops: z.array(OpSchema).min(1) });
const InsertAtBody = z.object({ atSeconds: z.number().min(0), segment: SegmentSchema });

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

export function createTimelineRoutes(deps: RouteDependencies): Router {
  const router = Router();
  router.param("draftId", draftIdParam);

  function loadTimeline(draftId: string): Timeline | null {
    const draft = deps.draftsDb.getDraft(draftId);
    if (!draft) return null;
    // Lazily compile on first access so existing drafts pick up a timeline
    // without a migration pass.
    return draft.timeline ?? compileTimelineFromDraft(deps.draftsDb, draftId) ?? EMPTY_TIMELINE;
  }

  function commit(draftId: string, previous: Timeline, next: Timeline): void {
    const draft = deps.draftsDb.getDraft(draftId);
    const history = [...(draft?.timelineHistory ?? []), previous].slice(-TIMELINE_HISTORY_LIMIT);
    deps.draftsDb.updateDraft(draftId, { timeline: next, timelineHistory: history });
  }

  function respond(res: Response, timeline: Timeline): void {
    res.json({
      timeline,
      durationSeconds: Number(timelineDuration(timeline).toFixed(3)),
      segmentCount: timeline.segments.length,
    });
  }

  // Turns a rejected op into a 422 carrying which op failed and why, so an agent
  // can repair its own output instead of guessing.
  function handleOpError(err: unknown, res: Response, next: NextFunction): void {
    if (err instanceof TimelineOpError) {
      res.status(422).json({ error: err.message, opIndex: err.opIndex, op: err.op });
      return;
    }
    next(err);
  }

  // GET /api/timeline/:draftId
  router.get("/:draftId", (req: Request, res: Response, next: NextFunction) => {
    try {
      const timeline = loadTimeline(String(req.params.draftId));
      if (!timeline) { res.status(404).json({ error: "draft not found" }); return; }
      respond(res, timeline);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/ops  — apply a batch of edit operations
  router.post("/:draftId/ops", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const parsed = OpsBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid ops payload", detail: parsed.error.issues });
        return;
      }
      const current = loadTimeline(draftId);
      if (!current) { res.status(404).json({ error: "draft not found" }); return; }

      let next_: Timeline;
      try {
        next_ = applyOps(current, parsed.data.ops as Op[]);
      } catch (err) {
        handleOpError(err, res, next);
        return;
      }
      commit(draftId, current, next_);
      respond(res, next_);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/insert-at  — the "put this in at 42s" shortcut
  router.post("/:draftId/insert-at", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const parsed = InsertAtBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid insert-at payload", detail: parsed.error.issues });
        return;
      }
      const current = loadTimeline(draftId);
      if (!current) { res.status(404).json({ error: "draft not found" }); return; }

      let next_: Timeline;
      try {
        next_ = applyOps(current, insertAtOps(current, parsed.data.atSeconds, parsed.data.segment));
      } catch (err) {
        handleOpError(err, res, next);
        return;
      }
      commit(draftId, current, next_);
      respond(res, next_);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/timeline/:draftId/rhythm — pacing analysis, no changes made
  router.get("/:draftId/rhythm", (req: Request, res: Response, next: NextFunction) => {
    try {
      const timeline = loadTimeline(String(req.params.draftId));
      if (!timeline) { res.status(404).json({ error: "draft not found" }); return; }
      const platform = req.query["platform"] as Platform | undefined;
      const findings = analyzeRhythm(timeline, { platform });
      res.json({
        ...describeTimeline(timeline),
        findings,
        // Proposed, not applied — the caller decides whether to act.
        proposedOps: planRhythmFixes(timeline, findings),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/rhythm/apply — accept the proposed fixes
  router.post("/:draftId/rhythm/apply", validate(Bodies.rhythmApply), (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const current = loadTimeline(draftId);
      if (!current) { res.status(404).json({ error: "draft not found" }); return; }
      const { platform } = (req.body ?? {}) as { platform?: Platform };
      const findings = analyzeRhythm(current, { platform });
      const ops = planRhythmFixes(current, findings);
      if (ops.length === 0) { res.json({ applied: 0, findings, ...describeTimeline(current) }); return; }

      let next_;
      try {
        next_ = applyOps(current, ops);
      } catch (err) {
        handleOpError(err, res, next);
        return;
      }
      commit(draftId, current, next_);
      res.json({ applied: ops.length, findings, timeline: next_, ...describeTimeline(next_) });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/remove-ranges
  // Applies a cut list (from a paper cut, or hand-authored) to a source segment.
  router.post("/:draftId/remove-ranges", validate(Bodies.removeRanges), (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const { segmentId, ranges } = (req.body ?? {}) as {
        segmentId?: string;
        ranges?: Array<{ start: number; end: number; label?: string }>;
      };
      if (!segmentId || !Array.isArray(ranges) || ranges.length === 0) {
        res.status(400).json({ error: "segmentId and a non-empty ranges array are required" });
        return;
      }
      const current = loadTimeline(draftId);
      if (!current) { res.status(404).json({ error: "draft not found" }); return; }

      let next_;
      try {
        next_ = applyOps(current, planRangeRemoval(current, segmentId, ranges));
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("planRangeRemoval")) {
          res.status(400).json({ error: err.message });
          return;
        }
        handleOpError(err, res, next);
        return;
      }
      commit(draftId, current, next_);
      res.json({
        removedSeconds: Number((timelineDuration(current) - timelineDuration(next_)).toFixed(3)),
        timeline: next_,
        ...describeTimeline(next_),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/undo
  router.post("/:draftId/undo", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }
      const history = draft.timelineHistory ?? [];
      if (history.length === 0) { res.status(409).json({ error: "nothing to undo" }); return; }

      const restored = history[history.length - 1];
      deps.draftsDb.updateDraft(draftId, {
        timeline: restored,
        timelineHistory: history.slice(0, -1),
      });
      respond(res, restored);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/recompile — discard edits, rebuild from the script
  router.post("/:draftId/recompile", (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const current = loadTimeline(draftId);
      const rebuilt = compileTimelineFromDraft(deps.draftsDb, draftId);
      if (!rebuilt || !current) { res.status(404).json({ error: "draft not found or has no script" }); return; }
      commit(draftId, current, rebuilt);
      respond(res, rebuilt);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/timeline/:draftId/photo-story
  //
  // Replaces the draft's timeline with a planned photo story: sources a picture
  // per scene, times them against the narration that actually exists, plans the
  // camera moves and transitions, and colour-matches the set.
  //
  // Destructive by design — it REPLACES rather than appends, because running it
  // twice should give one story and not two stacked ones. The previous timeline
  // goes onto the undo stack like any other edit.
  router.post("/:draftId/photo-story", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }

      const variant = getActiveVariant(draft);
      if (!variant || variant.scenes.length === 0) {
        res.status(409).json({ error: "draft has no active script to build a story from" });
        return;
      }

      // `captions: false` leaves the photos clean, for players that show the
      // transcript beside the video instead of on it.
      const body = req.body as { imageSource?: string; seed?: number; secondsPerImage?: number; captions?: boolean };
      const imageSource = resolveImageSource(body.imageSource ?? draft.visualConfig.imageSource);
      const target = getDeliveryTarget(draft.visualConfig.deliveryPreset);

      // Host names come out of the environment the scriptwriter reads, so a
      // beat labelled "anurag_surprised" can be recognised as a presenter
      // reaction rather than searched for as a subject.
      const hostNames = [process.env.HOST_A_NAME, process.env.HOST_B_NAME].filter(Boolean) as string[];

      const scenes: SceneBrief[] = variant.scenes.map((s) => ({
        sceneId: s.sceneId,
        // NOT `visual.asset` raw. That is an asset LABEL, not a query — live
        // drafts produce "data_graph_f&b_spike" and "gpu_cloud_network_overlay".
        // A null keyword means the beat has no photographable subject, and the
        // empty string routes it straight to generation.
        keyword: sceneKeyword(s.visual.asset, s.visual.action, hostNames) ?? "",
        // The spoken line, burned in. Most of Instagram and Facebook watch
        // muted, so an uncaptioned photo story is a photo story nobody reads.
        caption: body.captions === false ? "" : s.audio?.text ?? "",
        // Both halves. The sensitive term, and the real subject, routinely
        // appear in only one of them.
        text: `${s.visual.action ?? ""} ${s.audio?.text ?? ""}`.trim(),
      }));

      // Per-scene narration, when the voice step has run. Absent for a silent
      // delivery, which correctly falls through to fixed timing.
      const sceneAudioDir = path.resolve(deps.outputBase, draftId, "voiceover_scenes");
      const audioPaths = target.audio
        ? variant.scenes.map((s, idx) => {
            const p = path.join(sceneAudioDir, `scene_${idx}_${s.sceneId}.mp3`);
            return fs.existsSync(p) ? p : undefined;
          })
        : undefined;

      // Word timings, when the voice step has run. ElevenLabs aligns per
      // CHARACTER; captions.ts groups those into words.
      const alignments = target.audio
        ? variant.scenes.map((s, idx) => {
            const p = path.join(sceneAudioDir, `scene_${idx}_${s.sceneId}.timestamps.json`);
            if (!fs.existsSync(p)) return undefined;
            try {
              const j = JSON.parse(fs.readFileSync(p, "utf8"));
              const characters: string[] = j.characters ?? [];
              const starts: number[] = j.character_start_times_seconds ?? [];
              const ends: number[] = j.character_end_times_seconds ?? [];
              return characters.length ? { characters, starts, ends } : undefined;
            } catch {
              return undefined;
            }
          })
        : undefined;

      const built = await buildPhotoStoryForDraft({
        draftId,
        scenes,
        documentText: [
          draft.topic,
          ...variant.scenes.map((s) => `${s.visual.action} ${s.audio?.text ?? ""}`),
        ].join("\n"),
        imageSource,
        outputDir: path.resolve(deps.outputBase, draftId, "story_images"),
        canvas: target.master,
        safeAreaInset: target.safeAreaInset,
        loop: target.loop,
        audioPaths,
        alignments,
        secondsPerImage: body.secondsPerImage,
        seed: body.seed,
      });

      if (built.ops.length === 0) {
        res.status(422).json({ error: "no usable images", report: built.report, warnings: built.warnings });
        return;
      }

      const previous = loadTimeline(draftId) ?? EMPTY_TIMELINE;
      const next = applyOps(EMPTY_TIMELINE, built.ops);
      commit(draftId, previous, next);
      deps.draftsDb.updateDraft(draftId, {
        visualConfig: { ...draft.visualConfig, imageSource },
      });

      // Carried on the draft so the render's master pass can add the score to
      // the same list rather than starting a second one.
      deps.draftsDb.updateDraft(draftId, { assetManifest: built.assets });

      res.json({
        timeline: next,
        durationSeconds: Number(timelineDuration(next).toFixed(3)),
        segmentCount: next.segments.length,
        report: built.report,
        warnings: built.warnings,
        counts: built.counts,
      });
    } catch (err) {
      handleOpError(err, res, next);
    }
  });

  /**
   * Replaces the pictures the critic rejected.
   *
   * Scoped hard on purpose. It touches ONLY the segments named in the repair
   * list, it re-sources with the failed image banned, and it swaps the file
   * path in place rather than rebuilding the story — so shot durations, camera
   * moves, captions and audio, all of which were correct, survive untouched.
   * Rebuilding the whole timeline to fix one photograph would throw away good
   * work to repair bad work.
   *
   * Returns what actually changed. A repair that could not source a better
   * picture is simply left out, not reported as fixed.
   */
  async function autoRepair(
    draftId: string,
    draft: ScriptDraft,
    timeline: Timeline,
    repairs: RepairAction[]
  ): Promise<Array<{ segmentId: string; from: string; to: string }>> {
    const variant = getActiveVariant(draft);
    if (!variant) return [];

    const target = getDeliveryTarget(draft.visualConfig.deliveryPreset);
    const hostNames = [process.env.HOST_A_NAME, process.env.HOST_B_NAME].filter(Boolean) as string[];
    const byId = new Map(timeline.segments.map((seg, i) => [seg.id, { seg, i }]));

    // Every image already on the timeline is off-limits for a replacement —
    // not just the rejected one. Handing a repair the picture from the shot
    // next door fixes the finding and creates a duplicate.
    const inUse = timeline.segments
      .filter((seg) => seg.kind === "image")
      .map((seg) => (seg as ImageSegment).srcPath);

    const applied: Array<{ segmentId: string; from: string; to: string }> = [];
    const ops: Op[] = [];

    for (const repair of repairs) {
      const hit = byId.get(repair.segmentId);
      if (!hit || hit.seg.kind !== "image") continue;
      const old = hit.seg as ImageSegment;

      // The scene this segment came from, by position — the same mapping the
      // critic used to assign intent.
      const scene = variant.scenes[hit.i];
      if (!scene) continue;

      const rebuilt = await buildPhotoStoryForDraft({
        draftId,
        scenes: [{
          sceneId: scene.sceneId,
          keyword: sceneKeyword(scene.visual.asset, scene.visual.action, hostNames) ?? "",
          caption: scene.audio?.text ?? "",
          text: `${scene.visual.action ?? ""} ${scene.audio?.text ?? ""}`.trim(),
        }],
        documentText: draft.topic,
        imageSource: resolveImageSource(draft.visualConfig.imageSource),
        outputDir: path.resolve(deps.outputBase, draftId, "story_images"),
        canvas: target.master,
        safeAreaInset: target.safeAreaInset,
        loop: false,
        excludeFiles: inUse,
        // A repaired shot must not look like the one it replaced.
        seed: Date.now() % 100000,
      });

      // The rebuild returns insert ops for a fresh timeline; all this needs is
      // the file it managed to find.
      const replacement = rebuilt.ops
        .map((op) => (op.op === "insert" && op.segment.kind === "image" ? op.segment.srcPath : null))
        .find((p): p is string => !!p && path.resolve(p) !== path.resolve(old.srcPath));
      if (!replacement) continue;

      ops.push({ op: "delete", segmentId: old.id });
      ops.push({
        op: "insert",
        // Everything except the picture is carried over verbatim.
        segment: { ...old, srcPath: replacement, srcWidth: undefined, srcHeight: undefined },
        after: hit.i === 0 ? null : timeline.segments[hit.i - 1].id,
      });
      applied.push({ segmentId: old.id, from: old.srcPath, to: replacement });
      inUse.push(replacement);
    }

    if (ops.length === 0) return [];
    const next = applyOps(timeline, ops);
    commit(draftId, timeline, next);
    return applied;
  }

  // POST /api/timeline/:draftId/critique
  //
  // Looks at the rendered file and reports what is wrong with it. Everything
  // upstream judges by proxy — alt text, luma averages, pixel dimensions — and
  // all of it reported success on a render containing a Pikachu figure sold as
  // a gaming-cafe storefront. This is the only thing in the pipeline that sees.
  //
  // Reports, and with `?autofix=1` also REPAIRS.
  //
  // Report-only was the whole loop for a while, and it was the wrong shape: the
  // critic could see the wrong picture, name it, and emit a structured repair
  // action, and then the only thing that happened was JSON. Every other loop in
  // this pipeline closes; the one that operates on actual pixels did not.
  //
  // Autofix re-sources ONLY the segments that failed, with the rejected image
  // excluded so the second attempt cannot return the first answer, and splices
  // the replacements in as ordinary timeline ops. It does not re-render or
  // re-critique — that is the caller's next call, deliberately, so a repair
  // loop can never spend money in an unbounded circle inside one request.
  router.post("/:draftId/critique", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const draftId = String(req.params.draftId);
      const draft = deps.draftsDb.getDraft(draftId);
      if (!draft) { res.status(404).json({ error: "draft not found" }); return; }

      const rendered = path.resolve(deps.outputBase, draftId, "final_render.mp4");
      if (!fs.existsSync(rendered)) {
        res.status(409).json({ error: "nothing rendered yet — render the draft before critiquing it" });
        return;
      }

      const timeline = loadTimeline(draftId);
      if (!timeline || timeline.segments.length === 0) {
        res.status(409).json({ error: "draft has no timeline" });
        return;
      }

      // What each shot was SUPPOSED to be about. Without this the critic can
      // only judge whether a picture is competent, not whether it is the right
      // picture — and being the right picture is the failure that matters.
      const variant = getActiveVariant(draft);
      const hostNames = [process.env.HOST_A_NAME, process.env.HOST_B_NAME].filter(Boolean) as string[];
      const intentByScene = new Map<number, string>(
        (variant?.scenes ?? []).map((sc) => [
          sc.sceneId,
          subjectOnly(`${sc.visual.action ?? ""} ${sc.audio?.text ?? ""}`.trim(), hostNames),
        ])
      );

      let cursor = 0;
      const shots: ShotContext[] = timeline.segments.map((seg, i) => {
        const dur = segmentDuration(seg);
        const start = cursor;
        cursor += dur;
        const intent =
          seg.kind === "generated"
            ? intentByScene.get(seg.sceneId) ?? ""
            : intentByScene.get([...intentByScene.keys()][i]) ?? "";
        return { segmentId: seg.id, startSeconds: start, endSeconds: cursor, intent };
      });

      const { maxFrames } = (req.body ?? {}) as { maxFrames?: number };
      // A timeline of stills has no presenters, whatever the script's staging
      // said. Without this the critic blocks every frame for a missing host.
      const noPresenters = timeline.segments.every((seg) => seg.kind !== "generated");
      const report = await spend("vision.critique", draftId, ESTIMATE.vision(maxFrames ?? 8), () =>
        critiqueVideo(rendered, shots, { draftId, maxFrames, noPresenters }));

      // See, then learn. The critic is the only thing in the pipeline that looks
      // at the result, so it is the only source of a lesson grounded in what was
      // actually produced rather than in what a proxy signal predicted.
      const learned = recordLessonsOnce(
        distillBuildLessons(
          report.findings
            .filter((f) => f.kind === "wrong_subject")
            .map((f) => ({ kind: "critic_wrong_subject" as const, subject: f.observation.slice(0, 80) }))
        )
      );

      const repairs = planRepairs(report.findings);

      // `?autofix=1` (or {autofix:true}) applies what planRepairs proposed.
      const wantsFix = req.query["autofix"] === "1" || (req.body ?? {}).autofix === true;
      let applied: { segmentId: string; from: string; to: string }[] = [];
      let repairError: string | undefined;
      if (wantsFix && repairs.length > 0) {
        try {
          applied = await autoRepair(draftId, draft, timeline, repairs);
        } catch (fixErr) {
          // A failed repair must not lose the critique that earned it.
          repairError = (fixErr as Error).message;
        }
      }

      res.json({
        verdict: report.verdict,
        summary: summarise(report),
        lessons: learned.map((l) => l.rule),
        findings: report.findings,
        proposedRepairs: repairs,
        repaired: applied,
        repairError,
        rerenderRequired: applied.length > 0,
        discardedLowConfidence: report.discardedLowConfidence,
        cost: {
          framesExamined: report.framesExamined,
          estimatedTokens: report.estimatedTokens,
          naiveEstimatedTokens: report.naiveEstimatedTokens,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
