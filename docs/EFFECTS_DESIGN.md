# Effect Registry — Deep Dive & Implementation Plan

Status: **steps 0-4 are built.** Steps 5-6 remain.

---

## 1. Where effects actually stand today

| Piece | State |
|---|---|
| `Effect` schema (`pipeline/timeline.ts`) | ✅ exists — `{ id, target, type, at, duration?, params }` |
| Positioned relative to segment start | ✅ — insert/delete upstream cannot slide effects out of place |
| `addEffect` / `removeEffect` ops | ✅ validated |
| Routed to segments by the compiler | ✅ `RenderUnit.effects` |
| Folded into the chunk cache key | ✅ — changing an effect invalidates only that chunk |
| **Applied at render time** | ❌ **nothing consumes them** |

So the plumbing is real and the payload is inert. `renderTimeline` reads `unit.effects` for hashing and then ignores it. Every effect in the system today is a no-op that correctly busts a cache.

There is also a **precursor that should be absorbed**: `applyZoom()` in `web/index.html` implements a hardcoded scene-level zoom driven by `scene.actionMarker`. That is an effect, expressed outside the effect system.

---

## 2. What Phase 2 changed (this is the important part)

Before frame-locking, a browser-side effect was non-reproducible: it depended on wall-clock timing and whatever the compositor managed to paint. That made ffmpeg the only defensible place to put effects.

Frame-lock changed the calculus. Stages now render through `onFrame(t, state, dtMs)` as a **pure function of t**, CSS animations are pinned per frame, and randomness is seeded. A browser-side effect is now exactly as deterministic as an ffmpeg filter — and byte-identical output across runs is verified.

That unlocks a third option that did not previously exist: **composite imported footage into the stage** (a `<video>` element seeked per frame) and run browser effects over real footage. This is the strategic move, and it is the thing competitors compositing with filter graphs structurally cannot match.

---

## 3. The three lanes

| | **A — ffmpeg** | **B — stage** | **C — stage + source** |
|---|---|---|---|
| Applies to | any segment | generated only | any segment |
| Expressiveness | filters only | full DOM/CSS/canvas/SVG | full DOM over real footage |
| Cost | a re-encode per chunk | ~free (already drawing) | ~free + video decode |
| Deterministic | yes | yes (since Phase 2) | yes |
| Can do typography / motion graphics | no | yes | yes |
| Can do color grading / speed ramps | yes | poorly | poorly |
| Status | ready to build | ready to build | needs `<video>` in stage |

**They are complements, not competitors.** Color, speed and blur belong in ffmpeg; anything with type, layout or animation belongs in the browser. The registry must therefore declare a lane per effect, and the renderer must be able to run both against one chunk.

---

## 4. What we can actually do — the catalogue

Grouped by what they need. **Tier 1** is where the differentiation is.

### Tier 1 — motion graphics (lane B/C). The moat.
- **Lower third** — name/title card sliding in, styled with real typography.
- **Callout + leader line** — an arrow and label anchored to a point that can track a moving subject (pairs with the reframe detector we already have).
- **Kinetic type** — word-by-word emphasis, already half-built in `typography.html`.
- **Data card / chart** — built from the script's own claims. The `ResearchPack` already carries grounded claims; nothing turns them into visuals.
- **Counter / number ticker** — animate to a figure the narration says.
- **Quote card**, **chapter card**, **progress bar**, **logo bug**, **end card**.
- **Annotation over footage** (lane C) — circle a thing, blur a face, label a region.

### Tier 2 — transform & camera (lane A, or B for generated)
- **Zoom punch** (absorbs `applyZoom`), **Ken Burns**, **pan**, **shake**, **push in/out**, **rotate**.

### Tier 3 — color & look (lane A)
- **LUT / grade**, **saturation / exposure**, **shot match** (make an inserted clip belong), **vignette**, **film grain**, **duotone**, **black & white hit**.

### Tier 4 — time (lane A)
- **Speed ramp**, **freeze frame**, **reverse**, **hold on last frame**.

### Tier 5 — audio (already half-built)
- **Duck**, **SFX one-shot**, **filter sweep**, **silence**. `soundEffects.ts` already has the registry *pattern* (`SFX_RECIPES`) — it should become a lane of this registry rather than a parallel system.

---

## 5. Six weaknesses in the current model

### 5.1 `type` is an unvalidated string — **the biggest gap**
`type: z.string().min(1)` means `{ type: "make_it_pop" }` validates, plans, hashes, and silently renders nothing. An agent gets no feedback that it asked for something impossible. **The registry must back the schema**, so an unknown type is a 422 with the list of what exists.

### 5.2 `params` is unvalidated
`z.record(z.unknown())` accepts `{ scale: "banana" }`. Each effect type needs its own param schema, which also gives us free documentation and a Gemini schema for agents.

### 5.3 No lane declaration
Nothing says whether an effect is ffmpeg-side or stage-side, so the renderer cannot dispatch, and we cannot reject a lower-third on a source segment while lane C does not exist.

### 5.4 Split orphans effects — **verified live bug**
```
segment "a" (10s) with an effect at t=8
  → split at 2s
  → head "a" is now 2s, effect still targets "a" at t=8
```
The effect sits past the end of the segment it is attached to and will never fire — silently. `addEffect` validates `at <= duration`; `split` does not re-home or re-validate. **Fix: on split, effects whose `at` falls beyond the head move to the tail with `at -= splitPoint`.** Independently worth fixing regardless of the rest of this plan.

### 5.5 No z-order, no easing
Two overlays at the same instant have undefined stacking. And `at` + `duration` describes a window with no envelope — nearly every effect wants an in/out curve, or it pops.

### 5.6 Cache is single-tier
An effect change currently invalidates the whole chunk, forcing a full stage re-render. But an **ffmpeg-lane** effect could be applied *on top of* a cached stage render. Two-tier caching (`stage chunk` → `+ effects`) would make colour and transform tweaks near-instant.

---

## 6. Proposed design

### 6.1 The registry as the single source of truth

```ts
// pipeline/effects/registry.ts
export interface EffectDef<P> {
  type: string;
  lane: "ffmpeg" | "stage";
  appliesTo: Array<"source" | "generated">;
  params: z.ZodType<P>;
  defaultDuration?: number;
  zIndex?: number;
  describe(p: P): string;              // human/agent-readable summary
  ffmpeg?(p: P, ctx: EffectCtx): string;   // filter fragment (ffmpeg lane)
  // stage lane is implemented in stage-effects.js, keyed by the same type
}
```

One table drives: the Zod discriminated union for validation, the Gemini schema agents emit against, the renderer dispatch, the docs, and the UI picker. Adding an effect becomes one entry, not five edits.

### 6.2 Schema, tightened

```jsonc
{ "id": "...", "target": "seg_1", "type": "zoom_punch",
  "at": 1.2, "duration": 0.4,
  "easing": "ease-out",            // NEW
  "z": 10,                          // NEW — stacking
  "params": { "scale": 1.18 } }     // validated per type
```

### 6.3 Render dispatch

```
for each RenderUnit:
   stageEffects  = effects where lane === "stage"
   ffmpegEffects = effects where lane === "ffmpeg"

   generated → pass stageEffects into VIDEO_DATA; stage-effects.js applies them in onFrame(t)
   source    → (phase C) same, via <video> in the stage
   then      → if ffmpegEffects: one extra -vf pass over the chunk  [cache tier 2]
```

### 6.4 Stage-side contract

`stage-effects.js` registers per-type handlers with the same shape as `onFrame`:

```js
StageEffects.register('lower_third', {
  mount(el, params) { /* build DOM once */ },
  frame(el, params, localT, progress) { /* pure function of t */ },
});
```

`localT` is time since the effect started, `progress` is `0→1` across its duration with easing applied — so handlers never do their own timing and cannot drift.

---

## 7. Implementation plan

Each step ships independently and is useful alone.

### Step 0 — Fix the split/effect orphan bug ✅ DONE
Effects past the cut now move to the tail rebased to its own timeline; effects before it stay on the
head; an effect straddling the cut stays with the head and has its duration clamped to the boundary.
4 regression tests, including an invariant that every effect sits inside the segment it targets.

### Step 1 — Registry skeleton + schema tightening ✅ DONE
`pipeline/effects/registry.ts` with 12 effect definitions (7 ffmpeg lane, 5 stage lane), each with
its own Zod param schema, lane, `appliesTo`, default duration, z-index and `describe()`.
`addEffect` now validates through it: unknown type → rejection naming the valid types; bad or
out-of-range params → rejection naming the field; a stage effect on a source segment → rejected until
lane C exists. Defaults (duration, easing, z, params) are filled from the registry, so an agent only
supplies `target`, `type` and usually `at`. `easing` and `z` added to the schema. 27 tests.

**Still no rendering** — that is step 2. What changed is that an effect can no longer silently do
nothing: it is either a known, valid effect or a loud error.

### Step 2 — ffmpeg lane ✅ DONE (5 effects, not 6)
`zoom_punch`, `ken_burns`, `desaturate`, `vignette`, `grade` render as a filter pass over the
finished chunk. Two-tier caching implemented: the base chunk key covers segment content + stage
effects, and a separate fx key covers the ffmpeg effects on top.

**`speed_ramp` and `freeze_frame` were deliberately NOT shipped.** Both change a segment's duration,
which the timeline's arithmetic does not model — shipping them would silently desync everything
after them. The registry now rejects any ffmpeg-lane effect with no filter implementation, so they
fail loudly instead of doing nothing.

**Verified on simulated phone footage** (1920x1080, 29.97fps, 48kHz — all mismatched vs our canonical
spec):
- 3 effects applied in one pass: `grade, zoom_punch, vignette`
- Changing only the grade: base key **unchanged and reused**, fx key changed, re-render **0.8s vs
  1.7s** — the source extraction was not repeated.
- Outputs genuinely differ between grades (242KB vs 188KB).

**Known nuance:** all ffmpeg-lane effects share `zIndex: 0`, so their filter order follows insertion
order. `grade` before vs after `zoom_punch` is not strictly identical. Give them distinct z values
when it starts to matter.

### Step 3 — Stage lane ✅ DONE
`web/stage-effects.js` + `web/stage-effects.css`, wired into all three stages. Five handlers:
`lower_third`, `callout`, `counter`, `quote_card`, `progress_bar`. Each obeys
`mount(el, params)` / `frame(el, params, localT, progress, duration, sceneProgress)`, where progress
already has easing applied — handlers never do their own timing, so they cannot drift.

**Verified by looking at rendered frames**, not just by size deltas:
- Lower third with accent bar wiping in, bottom-left ✓
- Counter mid-count showing 22% at t=1.5s — mathematically correct for 0→40 with ease-out ✓
- Callout circle + label anchored at normalised x=0.7, y=0.35 ✓
- Progress bar tracking scene progress ✓

**Two real bugs found by looking at the output:**
1. The counter sat on top of the karaoke subtitle. Moved clear, and the layout validator now
   **catches fx/subtitle collisions systematically** rather than relying on someone noticing.
2. The truncation check was a false positive at large type: a fixed 2px tolerance made a healthy
   108px subtitle report ~17px of overflow, triggering three shrinks down to 60px on perfectly good
   text. Tolerance now scales with font size — **4 spurious degrade events → 0**.

### Step 4 — Lane C: source footage in the stage ✅ DONE
`web/source.html` composites imported footage as a `<video>` backdrop with the motion-graphics layer
on top. `stage-core.js` gained an async `prepareFrame(t)` hook; the frame-locked renderer awaits it
before capturing, so a seek always completes before the graphics are drawn over that frame.
`renderTimeline` routes a source segment through the stage **only when it carries stage effects** —
footage with no graphics keeps the cheap ffmpeg extraction path.

All five stage effects now declare `appliesTo: ["source", "generated"]`.

**Verified on the user's real 4K footage:** lower third, callout, counter and progress bar all
render over imported video.

**Bugs found by looking at the frames:**
1. An empty `#subtitle-wrap` rendered as a dark rounded rectangle floating over the footage —
   `style.css` gives the box a background, and nothing hid it when there was no narration. Now
   hidden unless there is text.
2. A hidden wrap reports an all-zero bounding rect, whose `top: 0` tripped the top-safe-zone check.
   The validator now skips elements that are not on screen. Layout warnings went from 4 to 0.

**Known cost:** compositing is slow — ~92s for 240 frames (0.4s/frame), dominated by the per-frame
video seek. Acceptable for now; the obvious optimisations are compositing against the proxy for
drafts, or decoding forward instead of seeking.

### Step 5 — Motion-graphics agent *(1.5 days)*
Emits `addEffect` ops against the registry's own schema, so it physically cannot ask for an effect that does not exist. Reads `ResearchPack` claims for data cards.

### Step 6 — Preview *(1 day, optional but high leverage)*
Mount the real stage in the dashboard and scrub effects live. Because preview and render share `stage-effects.js`, what you see is what ships.

**Total ≈ 6–7 days.** Steps 0–2 alone (a day and a half) get effects visibly working end to end.

---

## 8. Decisions I need from you

1. **Order.** I would do 0 → 1 → 2 (effects visible, fastest), then 3–4 (the differentiator). The alternative is 0 → 1 → 3 → 4, going straight for motion graphics and leaving colour/transform for later. Which matters more to you?
2. **Lane C priority.** Is "graphics over imported footage" a near-term need, or is generated-scene polish the priority?
3. **Preview (step 6).** Worth a day now, or after the agents?
4. **Scope of the first catalogue.** The eleven effects above, or a narrower set done more thoroughly?
