import { test } from "node:test";
import assert from "node:assert";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnFfmpeg, FFMPEG } from "../core/ffmpeg";
import { buildTransitionFilter } from "../services/transitionFilter";
import { execFileSync } from "child_process";

// ─────────────────────────────────────────────────────────────────────────────
// The only test in this suite that renders anything.
//
// Every other test asserts on the MODEL of a video — a filter string, a
// duration number, an op list. That is why none of them caught the bugs this
// codebase's comments memorialise: the zoompan/xfade timebase bug that produced
// 79 frames where 146 were expected, the music bed mixed 20 dB too loud, the
// silent audio track that passed every size and duration check. All three are
// invisible to a string assertion and obvious to ffprobe.
//
// Opt-in because it shells out to ffmpeg and takes seconds:
//     RENDER_TESTS=1 npm test
// ─────────────────────────────────────────────────────────────────────────────

const ENABLED = process.env.RENDER_TESTS === "1";
const FPS = 30;

function ffprobe(args: string[]): string {
  const bin = FFMPEG.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace("ffmpeg", "ffprobe"));
  return execFileSync(bin, args, { encoding: "utf8" }).trim();
}

/** Exact decoded frame count — not the container's duration field, which lies. */
function frameCount(file: string): number {
  return Number(ffprobe([
    "-v", "error", "-count_frames",
    "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames",
    "-of", "default=nk=1:nw=1", file,
  ]));
}

function durationOf(file: string): number {
  return Number(ffprobe([
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=nk=1:nw=1", file,
  ]));
}

/**
 * Peak level in dBFS. Silence reads as -inf, which is the failure we care about.
 * ffmpeg reports filter output on STDERR, which is why this goes through
 * spawnFfmpeg (it resolves with stderr) rather than reading stdout.
 */
async function peakDb(file: string): Promise<number> {
  const log = await spawnFfmpeg(["-hide_banner", "-i", file, "-af", "astats=measure_overall=Peak_level", "-f", "null", "-"]);
  const m = log.match(/Peak level dB:\s*(-?[\d.]+|-inf)/);
  if (!m) return -Infinity;
  return m[1] === "-inf" ? -Infinity : Number(m[1]);
}

/** A solid-colour clip with an audible tone — cheap, deterministic, no fixtures. */
async function makeClip(file: string, seconds: number, color: string, hz: number): Promise<void> {
  await spawnFfmpeg([
    "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x240:r=${FPS}:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=${hz}:duration=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    "-t", String(seconds), file,
  ]);
}

test("golden render", { skip: ENABLED ? false : "set RENDER_TESTS=1 to run" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-golden-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const a = path.join(dir, "a.mp4");
  const b = path.join(dir, "b.mp4");
  await makeClip(a, 2, "red", 440);
  await makeClip(b, 2, "blue", 880);

  await t.test("a hard cut keeps every frame of both clips", async () => {
    const out = path.join(dir, "cut.mp4");
    const { filter, totalSeconds } = buildTransitionFilter([2, 2], [null], [0, 0], FPS);
    await spawnFfmpeg([
      "-y", "-i", a, "-i", b, "-filter_complex", filter,
      "-map", "[vout]", "-map", "[aout]", "-pix_fmt", "yuv420p",
      "-c:v", "libx264", "-c:a", "aac", out,
    ]);

    // 4s minus ONE FRAME. A "hard cut" is rendered as a 1-frame xfade rather
    // than a concat (see buildTransitionFilter), so it costs exactly 1/fps per
    // join. That is a real, deliberate property of this renderer and no test
    // asserted it before — the naive expectation of 4.000s is wrong.
    const expected = 4 - 1 / FPS;
    assert.ok(Math.abs(totalSeconds - expected) < 1e-6, `model says ${totalSeconds}, expected ${expected}`);
    // Within one frame. This is the assertion that catches a timebase bug:
    // a dropped stream shows up here as a count that is out by dozens.
    const frames = frameCount(out);
    assert.ok(Math.abs(frames - expected * FPS) <= 1, `expected ~${Math.round(expected * FPS)} frames, got ${frames}`);
    assert.ok(Math.abs(durationOf(out) - totalSeconds) < 0.1, "file duration matches the model");
  });

  await t.test("a dissolve shortens the file by exactly the blend", async () => {
    const out = path.join(dir, "dissolve.mp4");
    const { filter, totalSeconds } = buildTransitionFilter(
      [2, 2], [{ type: "dissolve", duration: 0.5 }], [0, 0], FPS
    );
    await spawnFfmpeg([
      "-y", "-i", a, "-i", b, "-filter_complex", filter,
      "-map", "[vout]", "-map", "[aout]", "-pix_fmt", "yuv420p",
      "-c:v", "libx264", "-c:a", "aac", out,
    ]);

    // 2 + 2 - 0.5. The model and the file agreeing here is the whole point of
    // transitionOverlap() living in the document rather than in the renderer.
    assert.equal(totalSeconds, 3.5);
    const frames = frameCount(out);
    assert.ok(Math.abs(frames - 3.5 * FPS) <= 1, `expected ~${3.5 * FPS} frames, got ${frames}`);
  });

  await t.test("the rendered audio is not silent", async () => {
    const out = path.join(dir, "cut.mp4");
    const peak = await peakDb(out);
    // A silent track passes every duration and file-size check in this
    // codebase. It does not pass this one.
    assert.ok(peak > -50, `audio peak ${peak} dBFS — track is effectively silent`);
  });

  await t.test("no frame is fully black", async () => {
    const out = path.join(dir, "dissolve.mp4");
    const log = await spawnFfmpeg(["-hide_banner", "-i", out, "-vf", "blackdetect=d=0.1:pic_th=0.98", "-f", "null", "-"]);
    assert.ok(!log.includes("black_start"), "render contains a black hole where a shot should be");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Regression: the transition graph must be built from the VIDEO stream's
// duration, not the container's.
//
// A chunk's container is as long as its longest stream, and muxed audio
// routinely outruns the picture by a few milliseconds. Offsets are cumulative,
// so that error compounds along the xfade chain until the final transition is
// aimed past the end of its input. Measured on ten real chunks: fed container
// durations the graph claimed 19.96s and ffmpeg produced 2.53s of picture; fed
// video durations it claimed 19.83s and produced 19.84s.
// ─────────────────────────────────────────────────────────────────────────────

test("transition offsets follow the picture, not the container", { skip: ENABLED ? false : "set RENDER_TESTS=1 to run" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-drift-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  // Chunks whose AUDIO is deliberately longer than their VIDEO — exactly the
  // shape the per-scene mux produces.
  const paths: string[] = [];
  for (let i = 0; i < 6; i++) {
    const p = path.join(dir, `c${i}.mp4`);
    await spawnFfmpeg([
      "-y",
      "-f", "lavfi", "-i", `color=c=${["red","blue","green","yellow","purple","orange"][i]}:s=320x240:r=${FPS}:d=2`,
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2.06",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", p,
    ]);
    paths.push(p);
  }

  const videoDur = (f: string) => Number(ffprobe([
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration",
    "-of", "default=nk=1:nw=1", f,
  ]));

  await t.test("the fixture really does have audio longer than video", () => {
    const container = durationOf(paths[0]);
    assert.ok(
      container - videoDur(paths[0]) > 0.02,
      "fixture is not exercising the bug: container and video are the same length"
    );
  });

  await t.test("a graph built on video durations renders in full", async () => {
    const durs = paths.map(videoDur);
    const seams = durs.slice(1).map((_, i) =>
      i === durs.length - 2 ? { type: "dissolve", duration: 0.5 } : { type: "cut", duration: 0 }
    );
    const { filter, totalSeconds } = buildTransitionFilter(durs, seams, durs.map(() => 0), FPS);

    const out = path.join(dir, "joined.mp4");
    await spawnFfmpeg([
      "-y", ...paths.flatMap((p) => ["-i", p]),
      "-filter_complex", filter, "-map", "[vout]", "-map", "[aout]",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", out,
    ]);

    const actual = videoDur(out);
    // The assertion the renderer itself makes, at the tolerance it uses.
    assert.ok(
      Math.abs(actual - totalSeconds) < 0.5,
      `graph claimed ${totalSeconds.toFixed(2)}s, ffmpeg produced ${actual.toFixed(2)}s of picture`
    );
  });
});
