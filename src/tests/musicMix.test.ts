import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { FFMPEG } from "../core/ffmpeg";
import { masterMixMusic, bedGainDb, BED_BELOW_VOICE_DB } from "../services/audioMaster";
import { decodeMono, findWindows, meanDb } from "../test/audioLevels";

const hasFfmpeg = spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;
const SECONDS = 12;

function ffmpeg(args: string[]): void {
  const r = spawnSync(FFMPEG, ["-y", "-v", "error", ...args], { stdio: "pipe" });
  assert.equal(r.status, 0, r.stderr?.toString());
}

test("bed gain from measured levels", () => {
  // The live render's stem and voice: the bed lands 15 dB under the voice.
  const live = bedGainDb({ voiceLufs: -15.2, musicLufs: -18.7 }, 0);
  assert.equal(live.bedBelowVoiceDb, BED_BELOW_VOICE_DB);
  assert.equal(bedGainDb({ voiceLufs: -15.2, musicLufs: -18.7 }, 4).bedBelowVoiceDb, BED_BELOW_VOICE_DB - 4);
  // The user ceiling still holds on top of the measured correction.
  assert.equal(bedGainDb({ voiceLufs: -15.2, musicLufs: -18.7 }, 99).bedBelowVoiceDb, BED_BELOW_VOICE_DB - 6);
  // A near-silent stem is not boosted without limit, and says so.
  assert.equal(bedGainDb({ voiceLufs: -15, musicLufs: -69 }, 0).clamped, true);
});

test("the mixed bed sits 10-20 dB under the voice between lines", { skip: !hasFfmpeg && "ffmpeg not installed" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-mix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const voice = path.join(dir, "voice.wav");
  const video = path.join(dir, "video.mp4");
  const music = path.join(dir, "music.wav");

  // Voice-band bursts: 1.6 s of speech, then a 0.4 s pause, like narration lines.
  ffmpeg(["-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*800*t)*lt(mod(t,2),1.6)':s=44100:d=${SECONDS}`, voice]);
  ffmpeg(["-f", "lavfi", "-i", `color=c=black:s=160x90:r=10:d=${SECONDS}`, "-i", voice,
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "192k", "-shortest", video]);
  // A steady, loud stem: the mix has to bring it down, not leave it where it arrived.
  ffmpeg(["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=44100:d=${SECONDS}`, "-af", "volume=0.5", music]);

  const report = await masterMixMusic(video, music, SECONDS);
  assert.equal(report.method, "measured");

  const mixed = decodeMono(video);
  const { speech, gaps } = findWindows(decodeMono(voice));
  // Away from the 1.5 s fade-in and the 2 s fade-out.
  const inBody = (w: [number, number]) => w[0] > 2 && w[1] < SECONDS - 2;
  const speechDb = meanDb(mixed, speech.filter(inBody));
  const gapDb = meanDb(mixed, gaps.filter(inBody));
  const below = speechDb - gapDb;
  assert.ok(gaps.filter(inBody).length >= 3, "the test signal should have pauses to measure");
  assert.ok(below >= 10 && below <= 20, `bed is ${below.toFixed(1)} dB under the voice in the gaps`);
});
