import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPhotoStory,
  chooseFit,
  maxPanAmount,
  maxZoomFor,
  sceneKeyword,
  type PhotoStoryInput,
  type SourceImage,
} from "../pipeline/photoStory";
import { TimelineSchema, applyOps, timelineDuration } from "../pipeline/timeline";

const VERT = { width: 1080, height: 1920 };
const HORIZ = { width: 1920, height: 1080 };

// Real dimensions from the six Pexels photographs the pipeline actually pulled.
const REAL: SourceImage[] = [
  { path: "a.jpg", width: 3277, height: 4915 },
  { path: "b.jpg", width: 4387, height: 6581 },
  { path: "c.jpg", width: 4000, height: 6000 },
  { path: "d.jpg", width: 3917, height: 5306 },
  { path: "e.jpg", width: 4024, height: 6048 },
  { path: "f.jpg", width: 4198, height: 6297 },
];

const base = (over: Partial<PhotoStoryInput> = {}): PhotoStoryInput => ({
  images: REAL,
  canvas: VERT,
  safeAreaInset: 0.06,
  timing: { kind: "fixed", secondsPerImage: 3 },
  loop: false,
  seed: 7,
  ...over,
});

test("resolution headroom", async (t) => {
  await t.test("a large photograph has plenty of room to push", () => {
    assert.ok(maxZoomFor(REAL[0], VERT) > 2.5, String(maxZoomFor(REAL[0], VERT)));
  });

  // The "800px turns to mush" rule, as arithmetic. This image is already being
  // enlarged to fill the frame, so any push at all makes it softer.
  await t.test("an undersized photograph has none", () => {
    assert.equal(maxZoomFor({ path: "s.jpg", width: 800, height: 1200 }, VERT), 1);
  });

  await t.test("headroom is capped so a huge source cannot request an absurd zoom", () => {
    assert.ok(maxZoomFor({ path: "h.jpg", width: 20000, height: 30000 }, VERT) <= 3);
  });
});

test("safe-area pan limit", async (t) => {
  // The opposite of the intuition that produced the first (wrong) derivation:
  // a gentle push displaces the subject barely at all, so at the zooms this
  // planner uses a full pan is safe even under an 18% crop.
  await t.test("a gentle push is safe even with a heavy safe-area bite", () => {
    assert.equal(maxPanAmount(1.12, 0.18), 1);
  });

  // Below roughly Z = 2 - 2·inset the answer is simply 1: the displacement is
  // too small to reach the edge whatever the amount. The limit only becomes a
  // real number above that, where a full-range pan does sweep the subject off.
  await t.test("the limit is unbinding at low zoom", () => {
    assert.equal(maxPanAmount(1.5, 0.06), 1);
    assert.equal(maxPanAmount(1.1, 0.06), 1);
  });

  await t.test("above that, more zoom buys LESS travel, because it displaces more", () => {
    assert.ok(maxPanAmount(2.5, 0.06) < 1);
    assert.ok(maxPanAmount(3, 0.06) < maxPanAmount(2.5, 0.06));
  });

  await t.test("a bigger safe-area bite allows less travel at the same zoom", () => {
    assert.ok(maxPanAmount(2.5, 0.3) < maxPanAmount(2.5, 0.02));
  });

  await t.test("no zoom means no travel", () => {
    assert.equal(maxPanAmount(1, 0.06), 0);
  });

  await t.test("the result is always a usable fraction", () => {
    for (const z of [1, 1.05, 1.2, 1.5, 2, 3]) {
      for (const i of [0, 0.02, 0.06, 0.18, 0.4]) {
        const a = maxPanAmount(z, i);
        assert.ok(a >= 0 && a <= 1 && Number.isFinite(a), `z=${z} i=${i} -> ${a}`);
      }
    }
  });
});

test("fit choice", async (t) => {
  // A cover crop on a portrait photograph in a landscape frame removes the top
  // and bottom — which, for a photograph of a person, is their head.
  await t.test("a portrait photo on a landscape canvas is blur-padded", () => {
    assert.equal(chooseFit(REAL[0], HORIZ), "blur-pad");
  });

  await t.test("a near-matching aspect is covered, since nothing meaningful is lost", () => {
    assert.equal(chooseFit({ path: "m.jpg", width: 1080, height: 1900 }, VERT), "cover");
  });
});

test("the plan", async (t) => {
  // The single loudest tell that a script assembled the edit.
  await t.test("no two consecutive shots move the same way", () => {
    const { shots } = buildPhotoStory(base());
    for (let i = 1; i < shots.length; i++) {
      assert.notEqual(shots[i].pan, shots[i - 1].pan, `shots ${i - 1}/${i} both pan ${shots[i].pan}`);
      assert.notEqual(
        shots[i].direction,
        shots[i - 1].direction,
        `shots ${i - 1}/${i} both push ${shots[i].direction}`
      );
    }
  });

  await t.test("it alternates axis, not just side", () => {
    const { shots } = buildPhotoStory(base());
    const horizontal = shots.filter((s) => s.pan === "left" || s.pan === "right").length;
    const vertical = shots.filter((s) => s.pan === "up" || s.pan === "down").length;
    assert.ok(horizontal > 0 && vertical > 0, `h=${horizontal} v=${vertical}`);
  });

  await t.test("the same seed always plans the same film", () => {
    const a = buildPhotoStory(base({ seed: 42 })).shots.map((s) => s.pan).join(",");
    const b = buildPhotoStory(base({ seed: 42 })).shots.map((s) => s.pan).join(",");
    assert.equal(a, b);
  });

  await t.test("a different seed plans a different one", () => {
    const a = buildPhotoStory(base({ seed: 1 })).shots.map((s) => s.pan).join(",");
    const b = buildPhotoStory(base({ seed: 9 })).shots.map((s) => s.pan).join(",");
    assert.notEqual(a, b);
  });

  // A static shot among moving ones reads as deliberate. A soft one reads as
  // broken, so an undersized image is held rather than pushed.
  await t.test("an undersized image is held still and reported", () => {
    const { shots, warnings } = buildPhotoStory(
      base({ images: [{ path: "tiny.jpg", width: 640, height: 960 }, ...REAL.slice(0, 2)] })
    );
    assert.equal(shots[0].pan, "none");
    assert.equal(shots[0].fromScale, 1);
    assert.equal(shots[0].toScale, 1);
    assert.match(warnings[0], /too small/);
  });

  // At the planner's working zoom the safe area is not the binding constraint,
  // so an 18% inset still permits a drift. That is the arithmetic being right,
  // not the rule being ignored — the check that it CAN suppress a pan lives in
  // the maxPanAmount tests above.
  await t.test("a heavy safe-area inset still allows the planner's gentle drift", () => {
    const { shots } = buildPhotoStory(base({ safeAreaInset: 0.18 }));
    assert.ok(shots.some((s) => s.pan !== "none"), "a gentle pan displaces too little to be unsafe");
    assert.ok(shots.every((s) => s.panAmount <= 0.45), "and it is still bounded");
  });

  await t.test("durations come from narration beats when supplied", () => {
    const { shots } = buildPhotoStory(
      base({
        images: REAL.slice(0, 3),
        timing: {
          kind: "narration",
          beats: [{ start: 0, end: 2 }, { start: 2, end: 5.5 }, { start: 5.5, end: 7 }],
        },
      })
    );
    assert.deepEqual(shots.map((s) => s.durationSeconds), [2, 3.5, 1.5]);
  });

  await t.test("a missing beat degrades to the previous duration rather than throwing", () => {
    const { shots } = buildPhotoStory(
      base({ images: REAL.slice(0, 3), timing: { kind: "narration", beats: [{ start: 0, end: 2 }] } })
    );
    assert.deepEqual(shots.map((s) => s.durationSeconds), [2, 2, 2]);
  });
});

test("transitions the plan chooses", async (t) => {
  // A dissolve on every seam is the other way to look machine-made.
  await t.test("fixed timing cuts throughout — there is no signal to justify a blend", () => {
    const { ops } = buildPhotoStory(base());
    assert.equal(ops.filter((o) => o.op === "setTransition").length, 0);
  });

  // A pause in the narration is the only signal available about whether a seam
  // is a hard change of subject or a continuation.
  await t.test("a pause between beats earns a dissolve", () => {
    const { ops } = buildPhotoStory(
      base({
        images: REAL.slice(0, 3),
        timing: {
          kind: "narration",
          beats: [
            { start: 0, end: 3 },
            { start: 3.9, end: 7 },   // 0.9s of silence before this one
            { start: 7.05, end: 10 }, // continuous
          ],
        },
      })
    );
    const trs = ops.filter((o) => o.op === "setTransition");
    assert.equal(trs.length, 1, "only the real pause should blend");
  });
});

test("the seamless loop closer", async (t) => {
  await t.test("ends on the opening image so the last frame matches the first", () => {
    const { shots } = buildPhotoStory(base({ images: REAL.slice(0, 3), loop: "seamless" }));
    assert.equal(shots.length, 4, "one extra segment is the cost of not jumping");
    assert.equal(shots[3].path, shots[0].path);
    // Runs the opening move in reverse, landing exactly where the film began.
    assert.equal(shots[3].fromScale, shots[0].toScale);
    assert.equal(shots[3].toScale, shots[0].fromScale);
  });

  await t.test("the loop point is crossfaded, not cut", () => {
    const { ops, shots } = buildPhotoStory(base({ images: REAL.slice(0, 3), loop: "seamless" }));
    const closer = ops.find(
      (o) => o.op === "setTransition" && o.from === shots[shots.length - 2].segmentId
    );
    assert.ok(closer, "the seam into the closer must dissolve or it visibly jumps");
  });

  await t.test("a non-looping plan adds nothing", () => {
    assert.equal(buildPhotoStory(base({ images: REAL.slice(0, 3), loop: false })).shots.length, 3);
  });
});

// The ops go straight into applyOps, so the registry and the timeline validate
// every one. A plan that cannot be applied is not a plan.
test("the plan is applicable", async (t) => {
  await t.test("every op survives applyOps", () => {
    const { ops } = buildPhotoStory(base());
    const tl = applyOps(TimelineSchema.parse({ segments: [], effects: [], transitions: [] }), ops);
    assert.equal(tl.segments.length, REAL.length);
    assert.equal(tl.effects.length, REAL.length);
    assert.ok(tl.effects.every((e) => e.type === "ken_burns"));
  });

  await t.test("the reported duration matches what the timeline computes", () => {
    const input = base({
      images: REAL.slice(0, 3),
      timing: {
        kind: "narration",
        beats: [{ start: 0, end: 3 }, { start: 4, end: 7 }, { start: 7.05, end: 10 }],
      },
    });
    const plan = buildPhotoStory(input);
    const tl = applyOps(TimelineSchema.parse({ segments: [], effects: [], transitions: [] }), plan.ops);
    assert.ok(
      Math.abs(timelineDuration(tl) - plan.totalSeconds) < 0.01,
      `plan says ${plan.totalSeconds}, timeline says ${timelineDuration(tl)}`
    );
  });

  await t.test("a seamless plan also applies cleanly", () => {
    const { ops } = buildPhotoStory(base({ images: REAL.slice(0, 3), loop: "seamless" }));
    assert.doesNotThrow(() =>
      applyOps(TimelineSchema.parse({ segments: [], effects: [], transitions: [] }), ops)
    );
  });

  await t.test("a single image plans without a transition or a crash", () => {
    const plan = buildPhotoStory(base({ images: REAL.slice(0, 1) }));
    assert.equal(plan.shots.length, 1);
    assert.doesNotThrow(() =>
      applyOps(TimelineSchema.parse({ segments: [], effects: [], transitions: [] }), plan.ops)
    );
  });

  await t.test("no images plans nothing", () => {
    const plan = buildPhotoStory(base({ images: [] }));
    assert.deepEqual(plan.ops, []);
    assert.equal(plan.totalSeconds, 0);
  });
});

// Every input below is a real `visual.asset` from a live draft.
test("scene keyword derivation", async (t) => {
  await t.test("a snake_case label becomes a search phrase", () => {
    assert.equal(sceneKeyword("gaming_cafe_interior", "", []), "gaming cafe interior");
  });

  // "spike", "animation" and "overlay" describe how a shot is MADE. They drag
  // the search away from the subject, which is the only thing a photo can show.
  await t.test("production vocabulary is stripped", () => {
    assert.equal(sceneKeyword("data_graph_f&b_spike", "", []), "data graph f&b spike");
    assert.equal(sceneKeyword("gpu_cloud_network_animation", "", []), "gpu cloud network");
    assert.equal(sceneKeyword("gaming_cafe_storefront_overlay", "", []), "gaming cafe storefront");
  });

  // A presenter reaction beat has no photographable subject. Searched anyway it
  // returned a stock photo of an unrelated surprised man.
  await t.test("a host reaction beat yields nothing to search for", () => {
    assert.equal(sceneKeyword("anurag_surprised", "", ["Kamal", "Anurag"]), "surprised");
    assert.equal(sceneKeyword("anurag_ui", "", ["Anurag"]), null);
  });

  await t.test("a label of pure production words falls back to the prose", () => {
    assert.equal(sceneKeyword("wide_shot_overlay", "Rows of servers humming in a dark hall", []), "rows of servers humming");
  });

  await t.test("nothing usable anywhere returns null, not a word salad", () => {
    assert.equal(sceneKeyword("overlay_ui_text", "", []), null);
    assert.equal(sceneKeyword(undefined, undefined, []), null);
  });

  await t.test("the phrase stays short enough for stock search to work", () => {
    const k = sceneKeyword("a_very_long_descriptive_asset_label_with_many_parts", "", []);
    assert.ok(k && k.split(" ").length <= 4, String(k));
  });
});
