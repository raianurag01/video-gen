import { test } from "node:test";
import assert from "node:assert";
import fs from "fs";
import path from "path";
import {
  computeStaticGain,
  buildPolishChain,
  dbToLinear,
  VOICE_BUS_LUFS,
  VOICE_BUS_CEILING_DBTP,
  MAX_STATIC_GAIN_DB,
  MAX_LIMITING_DB,
  type ClipMeasurement,
} from "../services/narrationPolish";

const m = (lufs: number, tp: number, dur = 5): ClipMeasurement => ({
  integratedLufs: lufs,
  truePeakDb: tp,
  durationSeconds: dur,
  reliable: dur >= 3,
});

test("static gain", async (t) => {
  await t.test("asks the limiter for no more than its allowance", () => {
    // A clip whose peak is already near the ceiling cannot be gained far, no
    // matter what the target says.
    const g = computeStaticGain(m(-30, -2));
    assert.equal(g.clampedBy, "peak");
    assert.ok(
      -2 + g.gainDb <= VOICE_BUS_CEILING_DBTP + MAX_LIMITING_DB + 1e-9,
      `resulting peak ${-2 + g.gainDb} asks the limiter for more than ${MAX_LIMITING_DB} dB`
    );
  });

  await t.test("a normal clip reaches the target rather than being throttled", () => {
    // Regression guard for the first version of this function, which clamped
    // against the raw peak and left every real clip ~7 dB under target.
    const g = computeStaticGain(m(-25.88, -6.98));
    assert.equal(g.clampedBy, "none", "a typical clip must not be clamped at all");
    assert.ok(Math.abs(g.gainDb - 9.88) < 0.01, `expected ~+9.88 dB, got ${g.gainDb}`);
  });

  await t.test("a clip already at target needs no gain", () => {
    const g = computeStaticGain(m(VOICE_BUS_LUFS, -10));
    assert.ok(Math.abs(g.gainDb) < 0.01);
  });

  await t.test("attenuates a clip that is too loud", () => {
    const g = computeStaticGain(m(-8, -1));
    assert.ok(g.gainDb < 0, "an over-loud clip must be turned down");
  });

  await t.test("a wild measurement cannot produce a wild gain", () => {
    // A 2-second clip can under-fill EBU R128's 3s window and report nonsense.
    // The clamp turns that into a slightly-off clip, not a destroyed one.
    const g = computeStaticGain(m(-70, -60, 2));
    assert.equal(g.clampedBy, "range");
    assert.ok(Math.abs(g.gainDb) <= MAX_STATIC_GAIN_DB);
  });

  await t.test("short clips are flagged unreliable", () => {
    assert.equal(m(-20, -6, 2).reliable, false);
    assert.equal(m(-20, -6, 3).reliable, true);
  });
});

test("polish chain", async (t) => {
  await t.test("orders the stages so each one is doing its job", () => {
    const c = buildPolishChain({ gainDb: 3 });
    const at = (needle: string) => c.indexOf(needle);

    assert.ok(at("volume=") < at("highpass"), "static gain must be set first");
    assert.ok(at("highpass") < at("acompressor"), "rumble must not reach the compressor");
    assert.ok(at("deesser") < at("acompressor"), "de-ess before compressing, or it pumps on sibilants");
    assert.ok(
      at("acompressor") < at("equalizer=f=4200"),
      "the presence boost must land AFTER compression or it just gets squashed"
    );
    assert.ok(at("alimiter") > at("acompressor"), "limiter is last");
  });

  await t.test("contains no filter that changes duration", () => {
    // Caption word-timings are aligned to the original audio; any time-stretch
    // desyncs every subtitle in the scene.
    const c = buildPolishChain({ gainDb: 0 });
    for (const banned of ["atempo", "rubberband", "asetrate", "async", "loudnorm", "speechnorm"]) {
      assert.ok(!c.includes(banned), `${banned} changes or destabilises timing and must never appear`);
    }
  });

  await t.test("pins the sample rate so nothing silently resamples", () => {
    assert.match(buildPolishChain({ gainDb: 0 }), /sample_rates=44100/);
  });

  await t.test("stops the limiter from undoing the computed gain", () => {
    // alimiter's auto-level would "optimise" the output back up and discard the
    // static gain the whole cross-scene matching depends on.
    assert.match(buildPolishChain({ gainDb: 5 }), /alimiter=[^,]*level=0/);
  });

  await t.test("the limiter ceiling matches the configured dBTP", () => {
    const c = buildPolishChain({ gainDb: 0, ceilingDbTp: -3 });
    assert.ok(c.includes(`limit=${dbToLinear(-3)}`), "ceiling not translated to linear correctly");
    assert.ok(Math.abs(dbToLinear(-3) - 0.707945784) < 1e-6);
  });

  await t.test("hosts are separated by complementary EQ, not by character", () => {
    const a = buildPolishChain({ gainDb: 0, speakerId: "host_A" });
    const b = buildPolishChain({ gainDb: 0, speakerId: "host_B" });
    assert.notEqual(a, b, "the two hosts must be processed differently at all");
    assert.ok(a.includes("equalizer=f=4200"), "host_A presence band");
    assert.ok(b.includes("equalizer=f=3400"), "host_B presence band — offset from host_A");
    // Both must still be the same chain shape: same filters, same order.
    const shape = (s: string) => s.split(",").map((f) => f.split("=")[0]).join(">");
    assert.equal(shape(a), shape(b), "hosts must sound like one production");
  });

  await t.test("the compressor keeps its calibrated makeup", () => {
    // threshold and makeup are a matched pair, measured together. Neutral
    // makeup at this threshold lost ~3 dB and left every clip under target;
    // changing one without re-measuring the other silently breaks the level.
    const c = buildPolishChain({ gainDb: 0 });
    assert.match(c, /acompressor=[^,]*threshold=0\.25/, "compressor threshold was recalibrated without the makeup");
    assert.match(c, /acompressor=[^,]*makeup=1\.5/, "makeup must compensate the compressor's own reduction");
  });

  await t.test("the de-esser stays below its cliff", () => {
    // Intensity is raised to the 5th power internally. At 0.35 the filter
    // removes 4.4 dB from 8-10 kHz — brightness this voice needs.
    const m = buildPolishChain({ gainDb: 0 }).match(/deesser=i=([\d.]+)/);
    assert.ok(m, "de-esser missing");
    assert.ok(Number(m![1]) <= 0.32, `de-esser intensity ${m![1]} is past the measured cliff`);
  });

  await t.test("boosts presence rather than cutting it", () => {
    // Measured on the real voice: 3-5 kHz is the QUIETEST region of the
    // spectrum, ~13 dB below the fundamental. One research source recommended
    // cutting here; the measurement says the opposite.
    const c = buildPolishChain({ gainDb: 0 });
    assert.match(c, /equalizer=f=4200:t=q:w=1\.0:g=2\.0/, "presence must be a boost");
  });
});

test("the polish reaches the file the renderer actually reads", () => {
  // This is the bug that made the previous audio feature worthless: its filters
  // were applied only to the concatenated voiceover.mp3, which nothing renders.
  // The renderer resolves voiceover_scenes/, so the polish must be invoked on
  // the per-scene path.
  const root = path.resolve(__dirname, "..");
  const voice = fs.readFileSync(path.join(root, "server/routes/voice.ts"), "utf8");

  assert.match(voice, /polishNarrationClip\(scenePath/, "polish must run on the per-scene clip");

  // Must sit inside the per-scene function, before it hands the path back —
  // there are two concat call sites (mock and live), so comparing against the
  // first one is meaningless.
  const polishAt = voice.indexOf("polishNarrationClip(scenePath");
  const returnAt = voice.indexOf("return scenePath;", polishAt);
  assert.ok(polishAt !== -1, "polish is not called on the scene clip at all");
  assert.ok(
    returnAt !== -1 && returnAt > polishAt,
    "polish must run before the scene path is returned, so the file carries it"
  );

  const render = fs.readFileSync(path.join(root, "server/routes/render.ts"), "utf8");
  assert.match(render, /polishNarrationClip\(/, "the single-scene patch path must polish too");
});
