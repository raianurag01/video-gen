# Video Gen — Editing Roadmap

> [!NOTE]
> **Strategic direction has moved.** Product positioning, phases, go/no-go
> thresholds, and the breadth freeze now live in [`docs/STRATEGY.md`](STRATEGY.md).
> This document covers the *editing* roadmap only — the technical phases for
> moving from "generates a video" to "edits video like an editor."

Supersedes `implementation_plan.md` (that document targets the Adobe AE / Firefly direction
in `src/pipeline/render.ts`, which the dashboard draft flow replaced and which is now dead code).

**Goal:** move from "generates a video from a script" to "edits video the way an editor does."

**Sequencing principle:** each phase ships independently and is useful on its own. Nothing later
is blocked on the whole thing being done.

---

## Phase 0 — Stop the bleeding — ✅ DONE

These are bugs producing wrong output *today*. They must land first because the timeline model
in Phase 1 sits directly on top of them and would inherit every one.

| # | Fix | Where | Why it blocks |
|---|---|---|---|
| 0.1 ✅ | Honour the selected variant | `routes/render.ts` (5 sites), `routes/style.ts` (4 sites) | Renders variant 1's subtitles over variant 2's audio, silently. Add `activeVariantId` to the draft; replace every `Object.keys(draft.variants)[0]`. |
| 0.2 ✅ | Re-apply music/SFX after a scene patch | `routes/render.ts` `renderRealVideoPatch` | The patch re-concats over `final_render.mp4`, stripping the mastered music and every SFX. |
| 0.3 ✅ | Fix the layout validator's canvas assumption | `test/layoutValidator.ts` | Hardcodes 1080×1920 while preflight opens the viewport at `preset.width/height`. Safe-zone math is wrong at every non-native preset. Pass real dimensions in. |
| 0.4 ✅ | Delete the lying comment | `services/videoRenderer.ts` (~L369–376) | Documents a scale/crop at mux time that does not exist in the code. Either implement it or remove it — but do not leave it. |
| 0.5 ✅ | Wire `AbortSignal` + a cancel endpoint | `routes/render.ts`, `videoRenderer.ts` | Every signature already threads the signal; `renderRealVideo` passes `undefined`. A wedged render can't be stopped. |
| 0.6 ✅ | Run the whole test suite | `package.json` | `npm test` runs 1 of 8 test files. Change to a glob. |

**Still outstanding from this phase (left alone deliberately):**
- `src/agents/scriptCritic/validators.ts` is unimported — but it's untracked WIP, so it's the
  author's call whether it's dead or unfinished.
- `src/pipeline/render.ts` + nexrender is the dead AE path, but `pipeline/queue.ts` and two test
  files still import it — removing it is a real change, not a cleanup.
- `app.db` still lives in `src/test/`.
- The stages are still hand-tuned to absolute 1080×1920 pixels, so non-native presets render those
  layouts at the wrong scale. The validator now reports this honestly instead of hiding it; making
  the stages resolution-independent is Phase 2 work.

---

## Phase 1 — The timeline document (the keystone) — ✅ DONE

Everything downstream depends on this. Today the timeline is implicit: `variant.scenes[]`, one
chunk per scene, concatenated in array order. There is no way to represent a piece of video you
did not generate, no absolute time, and no representation of an effect.

**Deliverables:**

1. ✅ **Schema** (Zod, in `src/pipeline/timeline.ts`) — segments + effects, with **separate A and V
   tracks** so a segment can carry an audio/video offset. This is what makes J-cuts and L-cuts
   representable later; retrofitting it is expensive, so it goes in now even though nothing uses
   it yet.

   ```jsonc
   { "segments": [
       { "id": "s1", "kind": "source",    "srcPath": "...", "inPoint": 0, "outPoint": 42.0,
         "audioOffset": 0 },
       { "id": "s2", "kind": "generated", "sceneId": 7, "stage": "typography.html" } ],
     "effects": [
       { "id": "e1", "target": "s2", "type": "zoom_punch", "at": 0, "duration": 0.4 } ] }
   ```

2. ✅ **`applyOps(timeline, ops)` reducer** — a pure, deterministic function over typed operations
   (`split`, `insert`, `delete`, `trim`, `reorder`, `addEffect`, `removeEffect`). Validates
   targets exist, timecodes fall inside segments, in/out points stay within source duration, and
   no gaps are introduced. Fully unit-testable with zero ffmpeg involvement — **write these tests
   first, they're the cheapest confidence in the whole project.**

3. ✅ **Undo history per draft** — implemented as bounded *snapshots*, not an op log.
   Replaying ops from a base would mint fresh ids on every `split`/`insert`, handing back a
   timeline whose segment ids no longer match what the client and any attached effects hold.
   Snapshots sidestep that entirely. Exposed as `POST /api/timeline/:draftId/undo`.

4. ✅ **Normalization pass** — before concat, transcode every segment to one canonical spec
   (resolution, fps, `yuv420p`, sample rate, `setsar=1`). Non-negotiable: the current stream-copy
   concat fast path will produce corrupt output the moment an uploaded clip meets a rendered chunk.

5. ✅ **The renderer consumes the timeline.** `VideoRenderer.renderTimeline()` renders a compiled
   plan; `POST /api/jobs/render-timeline` drives it. The legacy `render-video` path is untouched and
   still works, so this is additive — the two can be compared side by side before switching over. One code path, not two. This is the step
   people skip and regret.

6. ✅ **Segment cache** — `sha1(segment spec + effects + preset)` → `cache/<hash>.mp4`. An edit
   invalidates only what it touched. This is what makes editing feel interactive rather than a
   90-second wait per command, and it's the checkpoint idea already built in `pipeline/checkpoint.ts`
   finally applied where it pays.

---

## Phase 2 — Frame-locked rendering — ✅ DONE (opt-in)

Replace Playwright `recordVideo` with a virtual clock: override `performance.now`/`Date.now`/`rAF`
in an init script, step frame by frame, screenshot each, pipe to `ffmpeg -f image2pipe -framerate 30`.

**Why it's worth doing before the fancy agent work:**
- Kills the audio/video drift at its root (recording starts at page load, audio starts at
  `canplaythrough` — nothing compensates for the gap today).
- Output becomes deterministic and reproducible.
- Renders *faster* than real time instead of costing 1s of wall clock per 1s of video.
- **Unlocks compositing imported footage inside the stage** — you seek a `<video>` element per
  frame instead of hoping the recorder keeps up. This is the prerequisite for Phase 5's motion
  graphics over real footage.

✅ `stage-core.js` extracted; all three stages converted. The `timeupdate` (~4 Hz) drive is gone —
every stage now advances per frame, so kinetic typography actually animates.

**Verified empirically**, not just written:
- Three consecutive runs of the same scene produce **byte-identical** MP4s on all three stages.
- Frame-lock emits exactly `ceil(duration × fps)` frames at the requested fps. The legacy
  `recordVideo` path, on the same 2.00s input, produced **25 fps / 50 frames** — it captures at
  whatever rate it manages, which is the drift problem in one line of evidence.

**Two nondeterminism sources found and fixed during validation:**
1. `index.html` seeded its particle field, grid phases and glitch jitter from `Math.random()`.
   Replaced with `StageCore.makeRng(seed)` (mulberry32), seeded per scene.
2. A paint race: `page.screenshot()` could capture before the compositor had painted the frame we
   had just requested, showing up as ~0.5% byte drift between identical runs. Fixed with a
   double-rAF barrier plus `animations: "disabled"` on the screenshot.

**Still opt-in** behind `STAGE_FRAME_LOCK=1`. The legacy `recordVideo` path is untouched and
remains the default, so the two can be compared on real content before switching over.

**Not yet done:** compositing imported footage inside the stage (seeking a `<video>` element per
frame). The clock work that makes it possible is in place; the stage-side plumbing is not.

---

## Phase 3 — Ingest & prep: own the 75% — ✅ DONE (except shot-type)

Research finding: editors spend **3x more time preparing footage than editing it**, and ~75% of
the work happens outside the timeline. This phase is unglamorous and it's where the value is.

- ✅ Video upload route (`POST /api/media/upload`, multer, 2GB cap, extension allow-list, uuid
  filenames). `routes/files.ts` sandbox widened to `uploads/media` so proxies and thumbnails serve.
- ✅ Probe (`services/mediaProbe.ts`): duration, fps, resolution, audio presence, codecs, and
  container rotation — a phone clip is portrait despite a landscape frame, and missing that silently
  sideways-renders the footage.
- ✅ Proxy + 12-frame thumbnail strip. The proxy uses `-g 30` so seeking is instant; on the tiny
  synthetic test clips it is *not* smaller than the source, so its value here is cheap decode and
  fast scrubbing, not disk savings.
- ✅ **Transcript with word-level timings** via ElevenLabs Scribe (`services/transcribe.ts`), with
  diarization. Video is stripped to mono 16k before upload.
- ✅ **Semantic timecodes** (`pipeline/transcript.ts`): `resolveTimecode({ after: "the pricing
  change" })` returns a number, snapped to a real sentence boundary. Plus phrase search, silence
  detection, sentence boundaries and speaker turns. All pure, 23 tests.
- ✅ Scene detection via ffmpeg's scene-change score — **verified**: found the cut at exactly 2.0s on
  a red→blue test clip, and correctly found none in a continuous one.
- ⬜ Shot-type classification — needs a vision model; deferred with Phase 6's vision work.

**API surface:** `POST /api/media/upload`, `GET /api/media`, `GET /api/media/:id`,
`POST /api/media/:id/transcribe`, `POST /api/media/:id/resolve-timecode`,
`GET /api/media/:id/cut-points`, `GET /api/media/:id/search?q=`, `DELETE /api/media/:id`.

**Not yet connected:** an ingested asset cannot yet be turned into a timeline `source` segment in one
call — you can resolve a timecode and you can insert a segment, but nothing joins them. That bridge
is the first thing Phase 4 needs.

---

## Phase 4 — The two proven wins — ✅ DONE (detector unproven)

Validated by the entire AI-editing market. Both depend on Phase 3.

**4.1 Moment extraction** ✅ — `pipeline/moments.ts` (pure, 18 tests) + `agents/momentExtractor.ts`.

The split that matters: the model supplies **judgement only**. Every timecode it returns is then
snapped to a sentence boundary, clamped to the media, duration-checked against the platform band,
de-overlapped and re-ranked deterministically. A hallucinated or sloppy number cannot produce a clip
that starts mid-word or runs the wrong length.

Two rules worth keeping: an over-long clip is trimmed from the **end** (the opening is the hook), and
an under-length clip is **dropped rather than padded** — a 4s moment stretched to 21s is not the
moment the model found. Falls back to mechanical windowing if the model call fails.

**Bridge added:** `POST /api/media/:id/to-timeline` turns an ingested clip (or a set of extracted
moments) into a real timeline in one call — the join that was missing between Phases 1, 3 and 4.

**4.2 Auto-reframe** ✅ — `pipeline/reframe.ts` (pure, 22 tests) + `services/reframe.ts`.

Detection is pluggable; the crop *math* is the part that decides whether output looks professional or
seasick, so that is what is pure and tested: clamping (the window may never leave the frame),
hysteresis (hold still through wobble, follow a real move), a speed cap (no whip-pans), and opening
already framed on the subject rather than easing in from centre — the first second is the only one
reliably watched.

**Verified on real video:** 1280×720 → 404×720 crop → 1080×1920 out. A sweeping test detector
produced 12 keyframes travelling x=54→435, so the animated crop genuinely tracks rather than merely
compiling.

⚠️ **The Gemini vision detector has never run against the live API.** Shape and prompt are right;
treat the first real run as its validation. `centerDetector` is the default and costs nothing.

---

## Phase 5 — The editing agents — 🟡 PARTIAL (3 of 5)

Each is a pass over the timeline emitting **ops, not rewrites** (small, validatable, reversible).
Each follows the researcher's plan → act → verify → critique → repair shape, which is the strongest
pattern already in this codebase.

- ✅ **Paper-cut agent** (`agents/paperCut.ts` + `pipeline/editPasses.ts`). Two layers:
  *mechanical* (filler words, dead air — pure, free, no model) and *editorial* (repetition, false
  starts, tangents — opt-in model pass). Guard rails the model cannot override: a confidence floor
  and a cap on total runtime removed, applied highest-confidence-first so hitting the cap drops the
  model's own weakest suggestions. The filler list is deliberately conservative — "like"/"so"/"you
  know" are load-bearing, and stripping them makes people sound robotic.
  `planRangeRemoval()` compiles a cut list into split+delete ops, so it goes through exactly the same
  validation as a hand edit.
- 🟡 **Motion graphics** — the *rendering* is built (registry, ffmpeg lane, stage lane, lane C over
  imported footage; see EFFECTS_DESIGN.md). The **agent** that decides which graphic to place where
  is still to come.
- ✅ **Rhythm agent** (`analyzeRhythm` / `planRhythmFixes`). Numeric objective, so it verifies its
  own work — and a test written to check exactly that ("otherwise the pass is theatre") caught a real
  flaw: one punch-in at the midpoint of an 8s gap yields two 4s gaps, still over threshold. It now
  inserts `ceil(gap/maxStill)-1` events so every sub-gap clears. Deliberately refuses to "fix" a weak
  hook or a wrong total duration — those are content problems, and papering over them with an effect
  would hide a real one.
- ⬜ **Sound-design agent** — the subsystem exists (`masterMixMusic`, `overlaySoundEffects`); what is
  missing is giving an agent authorship over placement instead of deriving it from transition type.
- ✅ **Split edits (J/L cuts)** — `buildSplitEditFilter()` places each segment's audio independently
  at `segmentStart + audioOffset` while video concatenates in order. `amix` runs with `normalize=0`
  plus a limiter, because normalising would duck both tracks exactly where the split edit lives.
  Pure and unit-tested (10 tests); verified on real clips with identical video length across hard
  sync, J-cut and L-cut. The *agent* that decides where to place them is still to come.

---

## Phase 6 — Close the loop (the thing nobody has shipped)

Every tool in the market does one-shot generation. None of them learn.

Publish → pull the retention curve → locate the drop-off timestamp → correlate with what the edit
did there → `recordLesson()` → apply next time. The memory infrastructure
(`getRelevantLessons` / `formatLessonsBlock`) is already wired into three agents.

**Also in this phase: give the agents eyes.** After each pass, render a proxy, sample frames plus
the audio waveform, feed them to a vision model, critique, repair. Until this exists the agents are
script-followers, not editors — they emit a plan and never see the result.

---

## Honest sizing

Roughly **6–8 weeks** for all six phases at a steady pace. Phase 0 is days. Phases 0–2 alone leave
you with a correct, deterministic, fast renderer — worth doing even if everything after is dropped.

## Suggested first commit

Phase 0.1 (the variant bug). It's contained, it's corrupting real output, and it touches the exact
files Phase 1 will restructure — so it doubles as a guided tour of the render path.
