# Video Editor Agent — Harsh Critique

## What It Is

The "video editor" is spread across ~6 files: [`paperCut.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/agents/paperCut.ts) (transcript-level cuts), [`momentExtractor.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/agents/momentExtractor.ts) (clip finding), [`videoCritic.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/agents/videoCritic.ts) (frame QA), [`styleDirector.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/agents/styleDirector.ts) (visual style), [`editPasses.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/pipeline/editPasses.ts) (mechanical passes), [`timeline.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/pipeline/timeline.ts) (data model), and [`edit.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/cli/edit.ts) (CLI entrypoint).

---

## The Honest Assessment

The code is *well-written* at the line level — the comments are unusually good, the Zod schemas are tight, the guard rails in `PaperCutAgent` and `applyOps` are thoughtful. But as an **editing system**, it has five structural weaknesses that will bottleneck you hard as you scale.

---

## 🔴 Critique 1: It's Transcript-Only — Completely Blind to Audio & Visual Rhythm

The entire editing brain (PaperCut, MomentExtractor, editPasses) operates **exclusively on transcript text**. It can find filler words and pauses in speech, but it has:

- **Zero awareness of audio energy** (volume peaks, music beats, laughter, applause)
- **Zero awareness of visual motion** (subject movement, camera shifts, on-screen action)
- **Zero awareness of emotion in the voice** (pitch, speed, emphasis)

> [!CAUTION]
> A real editor doesn't just read a transcript — they *listen* and *watch*. Your system reads. A passage where someone whispers "and then she died" will be treated identically to someone screaming it. The MomentExtractor picks "hooks" from text alone, meaning it will miss every non-verbal moment that makes great clips: a reaction face, a pause for effect, a sudden laugh.

**The `analyzeRhythm` function in `editPasses.ts` is the most damning example:** it defines "visual events" as segment boundaries and effect start times — not actual visual change in the footage. A 10-second segment where the subject runs across the frame reads as "dead zone" while a 2-second segment of a static wall reads as "fine."

---

## 🔴 Critique 2: No Iterative Editing Loop — It's One-Shot, Fire-and-Forget

The PaperCutAgent calls Gemini **once**, gets a cut list, applies guard rails, done. The MomentExtractor calls Gemini **once**, gets moments, refines them, done. There is no:

- **Review-and-revise cycle**: The agent cannot look at what it produced and decide "this cut sounds choppy, let me adjust the boundary"
- **Multi-pass refinement**: A real edit is rough cut → fine cut → polish. This system does rough cut and ships it.
- **A/B comparison**: No mechanism to generate two versions of a cut and pick the better one.

The `videoCritic.ts` is the closest thing to a feedback loop, but it only runs **after rendering** and only checks for visual defects (wrong subject, watermarks). It never feeds back into the edit decisions. If the critic finds a problem, the system logs a warning — it doesn't re-edit.

> [!WARNING]
> The editorial pass in `paperCut.ts` (L96-125) sends the *entire* transcript to the model in one shot with a 40,000 character cap and a 60-second timeout. For a 2-hour interview, that's a truncated transcript getting one pass of judgement. No documentary editor works this way.

---

## 🔴 Critique 3: The CLI is a God Function That Bypasses Its Own Agents

[`edit.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/cli/edit.ts) is a 368-line `main()` that does everything in sequence: probe → transcribe → trim → reframe → build timeline → add effects → render. It calls `detectFiller` and `planRangeRemoval` directly — **it never instantiates `PaperCutAgent`**. The editorial pass, the confidence filtering, the removal cap — all of `PaperCutAgent.plan()` is dead code from the CLI's perspective.

The CLI also:
- Hard-codes effect parameters (contrast: 1.08, saturation: 1.15 at L271)
- Uses `spawnSync` for ffmpeg trimming (L205-211), blocking the event loop
- Never calls `analyzeRhythm` to check if the edit it just produced has pacing problems
- Never calls the `videoCritic` to QA its own output

**The agents exist but the primary entrypoint doesn't use half of them.** This is a system with a brain it never consults.

---

## 🔴 Critique 4: No Cross-Modal Alignment Between Audio Cuts and Visual Cuts

The `audioOffset` field on segments (the J-cut / L-cut support in `timeline.ts` L28-35) is documented with a comment that says *"Nothing renders this yet"*. This is the single most important editing technique for making cuts feel invisible, and it's a schema field with no implementation.

Meanwhile:
- Filler removal cuts audio **and** video at exactly the same frame — every cut will feel like a jump cut
- There's no crossfade/dissolve automatically applied after filler removal to smooth the visual discontinuity
- The `planRangeRemoval` function (editPasses.ts L37-108) does split+delete with no awareness of what's visually happening at the cut point — it will happily cut mid-gesture

The transitions system exists (`TransitionSchema`) but `edit.ts` never sets any. Every single cut in the output is a hard cut.

---

## 🔴 Critique 5: MomentExtractor Has No Feedback from Actual Performance

The `agentMemory` / lessons system feeds historical lessons into the MomentExtractor prompt (L75-77), but:

- There's no mechanism to track which extracted moments actually **performed** (views, retention, shares)
- The `score` field (0-1 confidence) the model returns is completely uncalibrated — there's no ground truth to train it against
- The `windowCandidates` fallback (L125) is a mechanical slicer with no intelligence at all — it just chops into even windows

> [!IMPORTANT]
> The lessons system in [`agentMemory.ts`](file:///d:/Anurag Rai/Video Gen/video-gen/src/pipeline/agentMemory.ts) is the right idea but it's passive: someone has to manually write lessons. There's no automated feedback loop where a clip that got 10x more views than average automatically teaches the extractor what worked.

---

## Five Concrete Improvements

### 1. Add Audio Feature Extraction Before the Model Pass

Before calling Gemini, run an audio analysis pass (loudness envelope via ffmpeg `ebur128`, VAD for speech/silence segmentation, optionally pitch tracking). Feed the model a transcript annotated with `[LOUD]`, `[WHISPER]`, `[LAUGHTER]`, `[APPLAUSE]` markers alongside the text. Cost: zero (ffmpeg is local). Impact: the model stops being deaf.

### 2. Implement a Rough→Fine→Polish Multi-Pass Loop

Split the edit into three passes:
1. **Rough cut**: Current PaperCut (bulk removal)
2. **Fine cut**: Re-examine each cut boundary ±1 second, snap to sentence boundaries AND zero-crossings in the audio waveform, auto-apply 50ms crossfades
3. **Polish**: Run `analyzeRhythm`, auto-fix dead zones, insert J/L-cuts at scene changes

Each pass validates against the previous. The fine cut can catch rough-cut errors (mid-word splits, awkward juxtapositions) that a single pass cannot.

### 3. Wire the Agents Into the CLI (or Replace the CLI With an Orchestrator)

Create an `EditOrchestrator` class that composes PaperCutAgent → RhythmAnalysis → VideoCritic in a pipeline. The CLI becomes a thin wrapper that parses args and calls `orchestrator.run()`. This also lets the web server and future API endpoints share the same flow. The orchestrator should have a `--dry-run` mode that shows the plan without rendering.

### 4. Implement Audio-Offset Rendering and Auto J/L-Cuts

The `audioOffset` field already exists. Implement it:
- In the renderer: offset the audio track by `audioOffset` seconds relative to the video cut
- In `planRangeRemoval`: after every filler removal, set a small negative `audioOffset` (-0.15s) on the next segment so the incoming audio leads the picture — this is the cheapest way to hide a jump cut
- In `planRhythmFixes`: at scene changes, auto-set a J-cut offset instead of (or in addition to) a zoom punch

### 5. Close the Performance Feedback Loop

Add a `publishedClips` table that tracks: clip ID → moment ID → platform → views/retention/shares after 24h/48h/7d. On each new extraction run:
- Pull the top 10% and bottom 10% of clips by retention
- Format them as few-shot examples in the MomentExtractor prompt: "This clip scored 92% retention: [transcript excerpt]. This clip scored 12% retention: [transcript excerpt]."
- Replace the static `score` with a calibrated prediction once you have ≥50 data points

This turns the moment extractor from a vibes-based guesser into a system that measurably improves with every video published.
