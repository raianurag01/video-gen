import test from "node:test";
import assert from "node:assert/strict";
import { pacedSpans, alignSceneTimings } from "../pipeline/timingAligner";
import { buildPacedConcatSegments } from "../server/routes/voice";

const DURATIONS = [2.0, 3.5, 1.2];
const PAUSES = [0.4, 0.03, 0.9];
const close = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, msg ?? `${a} != ${b}`);

test("pacedSpans: the one pause rule", async (t) => {
  await t.test("every pause but the last counts, however short", () => {
    const p = pacedSpans(DURATIONS, PAUSES);
    [0, 2.4, 5.93].forEach((s, i) => close(p.starts[i], s, `start ${i}: ${p.starts[i]}`));
    close(p.total, 7.13);
  });

  await t.test("the last pause is ignored", () => {
    close(pacedSpans(DURATIONS, [0.4, 0.03, 0]).total, pacedSpans(DURATIONS, [0.4, 0.03, 5]).total);
    assert.equal(pacedSpans(DURATIONS, PAUSES).segments.at(-1)?.kind, "speech");
  });

  await t.test("segment durations sum to the total", () => {
    const p = pacedSpans(DURATIONS, PAUSES);
    close(p.segments.reduce((n, s) => n + s.seconds, 0), p.total);
  });

  await t.test("a negative pause is no pause", () => {
    close(pacedSpans([1, 1], [-3, 0]).total, 2);
  });
});

test("the script's timestamps and the voiceover's silences agree", () => {
  const script = {
    framework: "explainer",
    meta: { totalSeconds: 10 },
    scenes: DURATIONS.map((_, i) => ({
      sceneId: i + 1,
      visual: { timestamp: i * 3, action: "", asset: "", transition: "cut" },
      audio: { timestamp: i * 3, text: "x", emphasis: [], pauseAfter: PAUSES[i] },
    })),
  } as any;
  const paths = ["a.mp3", "b.mp3", "c.mp3"];
  const probe = (p: string) => DURATIONS[paths.indexOf(p)];

  const aligned = alignSceneTimings(script, paths, probe);
  assert.deepEqual(aligned.scenes.map((s) => s.visual.timestamp), [0, 2.4, 5.93]);
  assert.equal(aligned.meta.totalSeconds, 7.1);

  // The 0.03 s pause the timestamps count is real silence in the track too.
  const segments = buildPacedConcatSegments(paths, script.scenes);
  assert.deepEqual(segments, [{ path: "a.mp3" }, { silenceSec: 0.4 }, { path: "b.mp3" }, { silenceSec: 0.03 }, { path: "c.mp3" }]);
  const audioTotal = segments.reduce((n, s) => n + (s.path ? probe(s.path) : s.silenceSec ?? 0), 0);
  close(audioTotal, 7.13);
});

test("a clip that fails to probe keeps its estimated span", () => {
  const script = {
    framework: "explainer",
    meta: { totalSeconds: 9 },
    scenes: [0, 4].map((ts, i) => ({
      sceneId: i + 1,
      visual: { timestamp: ts, action: "", asset: "", transition: "cut" },
      audio: { timestamp: ts, text: "x", emphasis: [], pauseAfter: 0.5 },
    })),
  } as any;
  const aligned = alignSceneTimings(script, ["a.mp3", "b.mp3"], (p) => (p === "a.mp3" ? 0 : 3));
  assert.deepEqual(aligned.scenes.map((s) => s.visual.timestamp), [0, 4.5]);
});
