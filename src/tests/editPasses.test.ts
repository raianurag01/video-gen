import { test } from "node:test";
import assert from "node:assert";
import {
  planRangeRemoval,
  detectFiller,
  summarizeFiller,
  analyzeRhythm,
  planRhythmFixes,
  describeTimeline,
} from "../pipeline/editPasses";
import { applyOps, timelineDuration, type Segment, type Timeline } from "../pipeline/timeline";
import type { Transcript } from "../pipeline/transcript";

const src = (id: string, inP: number, outP: number): Segment => ({
  kind: "source",
  id,
  srcPath: "C:/media/talk.mp4",
  inPoint: inP,
  outPoint: outP,
  srcDuration: 600,
  audioOffset: 0,
});

const gen = (id: string, sceneId: number, dur: number): Segment => ({
  kind: "generated",
  id,
  sceneId,
  stage: "typography.html",
  durationSeconds: dur,
  audioOffset: 0,
});

const tl = (...segments: Segment[]): Timeline => ({ version: 1, segments, effects: [], transitions: [] });

test("split can name its halves", async (t) => {
  await t.test("explicit ids let a multi-step plan reference what it creates", () => {
    const after = applyOps(tl(gen("a", 1, 10)), [
      { op: "split", segmentId: "a", at: 4, leftId: "head", rightId: "tail" },
      { op: "addEffect", effect: { target: "tail", type: "zoom_punch", at: 0 } },
    ]);
    assert.deepStrictEqual(after.segments.map((s) => s.id), ["head", "tail"]);
    assert.strictEqual(after.effects[0].target, "tail");
  });

  await t.test("effects follow the head when a split renames it", () => {
    const before: Timeline = {
      version: 1,
      segments: [gen("a", 1, 10)],
      effects: [{ id: "e1", target: "a", type: "vignette", at: 0, easing: "ease-out", params: {} }],
      transitions: [],
    };
    const after = applyOps(before, [
      { op: "split", segmentId: "a", at: 4, leftId: "head", rightId: "tail" },
    ]);
    assert.strictEqual(after.effects[0].target, "head");
  });

  await t.test("a colliding explicit id is rejected", () => {
    assert.throws(() =>
      applyOps(tl(gen("a", 1, 10), gen("b", 2, 5)), [
        { op: "split", segmentId: "a", at: 4, rightId: "b" },
      ])
    );
  });
});

test("range removal", async (t) => {
  await t.test("cutting an interior range shortens the timeline by exactly that much", () => {
    const before = tl(src("s", 0, 100));
    const ops = planRangeRemoval(before, "s", [{ start: 40, end: 50 }]);
    const after = applyOps(before, ops);
    assert.strictEqual(timelineDuration(after), 90);
    // The removed span must not survive anywhere.
    const covers = after.segments.map((sg: any) => [sg.inPoint, sg.outPoint]);
    assert.ok(covers.every(([i, o]: number[]) => o <= 40 + 1e-6 || i >= 50 - 1e-6), JSON.stringify(covers));
  });

  await t.test("cutting several ranges removes all of them", () => {
    const before = tl(src("s", 0, 100));
    const ops = planRangeRemoval(before, "s", [
      { start: 10, end: 15 },
      { start: 40, end: 50 },
      { start: 80, end: 82 },
    ]);
    const after = applyOps(before, ops);
    assert.strictEqual(timelineDuration(after), 100 - 5 - 10 - 2);
  });

  await t.test("a range touching the head or tail needs only one cut", () => {
    const before = tl(src("s", 0, 100));
    const head = applyOps(before, planRangeRemoval(before, "s", [{ start: 0, end: 10 }]));
    assert.strictEqual(timelineDuration(head), 90);
    const tail = applyOps(before, planRangeRemoval(before, "s", [{ start: 90, end: 100 }]));
    assert.strictEqual(timelineDuration(tail), 90);
  });

  await t.test("removing the whole span deletes the segment", () => {
    const before = tl(src("s", 0, 100), gen("g", 1, 5));
    const after = applyOps(before, planRangeRemoval(before, "s", [{ start: 0, end: 100 }]));
    assert.deepStrictEqual(after.segments.map((s) => s.id), ["g"]);
  });

  await t.test("overlapping ranges merge instead of double-cutting", () => {
    const before = tl(src("s", 0, 100));
    const after = applyOps(before, planRangeRemoval(before, "s", [
      { start: 40, end: 50 },
      { start: 45, end: 55 },
    ]));
    assert.strictEqual(timelineDuration(after), 85);
  });

  await t.test("ranges outside the segment are ignored, not clamped into a cut", () => {
    const before = tl(src("s", 20, 40));
    const after = applyOps(before, planRangeRemoval(before, "s", [{ start: 0, end: 5 }]));
    assert.strictEqual(timelineDuration(after), 20);
  });

  await t.test("refuses to plan against a generated segment", () => {
    assert.throws(() => planRangeRemoval(tl(gen("g", 1, 5)), "g", [{ start: 1, end: 2 }]), /source/);
  });
});

test("paper cut — filler detection", async (t) => {
  const transcript: Transcript = {
    text: "",
    durationSeconds: 20,
    words: [
      { text: "So", start: 0, end: 0.3 },
      { text: "um", start: 0.4, end: 0.7 },
      { text: "the", start: 0.8, end: 1.0 },
      { text: "point", start: 1.0, end: 1.5 },
      // 3s dead air
      { text: "is", start: 4.5, end: 4.8 },
      { text: "uh", start: 5.0, end: 5.3 },
      { text: "simple.", start: 5.4, end: 6.0 },
    ],
  };

  await t.test("catches filler words and long pauses", () => {
    const ranges = detectFiller(transcript);
    const report = summarizeFiller(ranges);
    assert.strictEqual(report.fillerWordCount, 2, "expected um + uh");
    assert.strictEqual(report.pauseCount, 1);
    assert.ok(report.removedSeconds > 2, `only ${report.removedSeconds}s flagged`);
  });

  await t.test("leaves breathing room rather than butt-splicing a pause", () => {
    const pause = detectFiller(transcript).find((r) => r.label?.includes("pause"))!;
    assert.ok(pause.start > 1.5, "cut should start after the previous word, not on it");
    assert.ok(pause.end < 4.5, "cut should end before the next word begins");
  });

  await t.test("does not touch load-bearing words that merely look like filler", () => {
    const t2: Transcript = {
      text: "", durationSeconds: 3,
      words: [
        { text: "like", start: 0, end: 0.4 },
        { text: "so", start: 0.5, end: 0.8 },
        { text: "you", start: 0.9, end: 1.2 },
        { text: "know", start: 1.2, end: 1.6 },
      ],
    };
    assert.strictEqual(detectFiller(t2).length, 0);
  });

  await t.test("each pass can be switched off independently", () => {
    assert.strictEqual(detectFiller(transcript, { removeLongPauses: false }).length, 2);
    assert.strictEqual(detectFiller(transcript, { removeFillerWords: false }).length, 1);
  });

  await t.test("the plan it produces actually shortens the timeline", () => {
    const before = tl(src("s", 0, 20));
    const ranges = detectFiller(transcript);
    const after = applyOps(before, planRangeRemoval(before, "s", ranges));
    assert.ok(timelineDuration(after) < 20);
    assert.strictEqual(
      Number(timelineDuration(after).toFixed(2)),
      Number((20 - summarizeFiller(ranges).removedSeconds).toFixed(2))
    );
  });
});

test("rhythm analysis", async (t) => {
  await t.test("flags a stretch with no visual change", () => {
    const findings = analyzeRhythm(tl(gen("a", 1, 12)), { maxStillSeconds: 3, minHookEvents: 1 });
    const dead = findings.filter((f) => f.kind === "dead_zone");
    assert.strictEqual(dead.length, 1);
    assert.strictEqual(dead[0].severity, "error", "12s of stillness is well past a warning");
  });

  await t.test("a well-cut timeline produces no dead zones", () => {
    const findings = analyzeRhythm(
      tl(gen("a", 1, 2), gen("b", 2, 2), gen("c", 3, 2), gen("d", 4, 2)),
      { maxStillSeconds: 3, minHookEvents: 1 }
    );
    assert.strictEqual(findings.filter((f) => f.kind === "dead_zone").length, 0);
  });

  await t.test("counts effects as visual events, not just cuts", () => {
    const withEffects: Timeline = {
      version: 1,
      segments: [gen("a", 1, 9)],
      effects: [
        { id: "e1", target: "a", type: "zoom", at: 2.5, easing: "ease-out", params: {} },
        { id: "e2", target: "a", type: "zoom", at: 5, easing: "ease-out", params: {} },
        { id: "e3", target: "a", type: "zoom", at: 7.5, easing: "ease-out", params: {} },
      ],
      transitions: [],
    };
    assert.strictEqual(
      analyzeRhythm(withEffects, { maxStillSeconds: 3, minHookEvents: 1 })
        .filter((f) => f.kind === "dead_zone").length,
      0
    );
  });

  await t.test("flags a weak opening — where the scroll decision happens", () => {
    const findings = analyzeRhythm(tl(gen("a", 1, 30)), { minHookEvents: 2 });
    assert.ok(findings.some((f) => f.kind === "weak_hook" && f.severity === "error"));
  });

  await t.test("checks total length against the platform band", () => {
    const over = analyzeRhythm(tl(gen("a", 1, 300)), { platform: "tiktok_reels" });
    assert.ok(over.some((f) => f.kind === "over_duration"));
    const under = analyzeRhythm(tl(gen("a", 1, 3)), { platform: "tiktok_reels" });
    assert.ok(under.some((f) => f.kind === "under_duration"));
  });
});

test("rhythm fixes", async (t) => {
  await t.test("adds a punch-in inside the stalled stretch, and it validates", () => {
    const before = tl(gen("a", 1, 12));
    const findings = analyzeRhythm(before, { maxStillSeconds: 3, minHookEvents: 1 });
    const ops = planRhythmFixes(before, findings);
    assert.ok(ops.length > 0);
    const after = applyOps(before, ops);
    assert.strictEqual(after.effects.length, ops.length);
    // The fix must land inside the segment it targets.
    assert.ok(after.effects[0].at >= 0 && after.effects[0].at <= 12);
  });

  await t.test("applying the fixes actually clears the finding", () => {
    const before = tl(gen("a", 1, 8));
    const first = analyzeRhythm(before, { maxStillSeconds: 3, minHookEvents: 1 });
    const after = applyOps(before, planRhythmFixes(before, first));
    const second = analyzeRhythm(after, { maxStillSeconds: 3, minHookEvents: 1 });
    assert.ok(
      second.filter((f) => f.kind === "dead_zone").length < first.filter((f) => f.kind === "dead_zone").length,
      "the fix should reduce dead zones, otherwise the pass is theatre"
    );
  });

  await t.test("does not invent fixes for content problems it cannot solve", () => {
    // A weak hook or a wrong duration is not fixable by adding an effect;
    // papering over it would hide a real problem.
    const findings = analyzeRhythm(tl(gen("a", 1, 2)), { platform: "tiktok_reels", minHookEvents: 5 });
    assert.ok(findings.some((f) => f.kind === "weak_hook" || f.kind === "under_duration"));
    assert.strictEqual(planRhythmFixes(tl(gen("a", 1, 2)), findings).length, 0);
  });
});

test("timeline description", async (t) => {
  await t.test("summarises what an agent needs to reason about", () => {
    const d = describeTimeline(tl(src("s", 0, 10), gen("g", 1, 5)));
    assert.deepStrictEqual(d, {
      durationSeconds: 15,
      segmentCount: 2,
      effectCount: 0,
      sourceSegments: 1,
      generatedSegments: 1,
    });
  });
});
