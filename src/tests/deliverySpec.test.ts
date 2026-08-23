import test from "node:test";
import assert from "node:assert/strict";
import {
  DELIVERY_PRESETS,
  getDeliveryTarget,
  itemDuration,
  needsNarration,
  resolveDeliveryPreset,
  scriptGuidance,
} from "../pipeline/deliverySpec";

test("delivery presets", async (t) => {
  // Every draft in the database predates this field. If an absent preset ever
  // resolved to anything other than the narrated short, every existing draft
  // would silently change what it renders.
  await t.test("a missing or unknown preset is the narrated short", () => {
    for (const v of [undefined, null, "", "gif", "photo_story", 7, {}]) {
      assert.equal(resolveDeliveryPreset(v), "short_video");
      assert.equal(needsNarration(v), true);
    }
  });

  await t.test("only the silent loop drops narration", () => {
    assert.equal(needsNarration("short_video"), true);
    assert.equal(needsNarration("fullscreen_video"), true);
    assert.equal(needsNarration("silent_loop"), false);
  });

  // A narrated item's length is measured from its audio file. Returning a
  // plausible-looking number here instead of null would desync every timecode
  // downstream while the timeline still looked correct.
  await t.test("narration timing refuses to invent a duration", () => {
    assert.equal(itemDuration(getDeliveryTarget("short_video")), null);
    assert.equal(itemDuration(getDeliveryTarget("fullscreen_video")), null);
  });

  await t.test("fixed timing supplies one", () => {
    assert.equal(itemDuration(getDeliveryTarget("silent_loop")), 3);
  });

  await t.test("a declared but unimplemented timing source throws", () => {
    const target = { ...getDeliveryTarget("silent_loop"), timingSource: "beat" as const };
    assert.throws(() => itemDuration(target), /not implemented/);
  });

  // A background loop is cover-cropped to a box nobody knows at render time, so
  // it needs far more margin than a video watched in the frame it was made for.
  await t.test("the loop reserves a much larger safe area", () => {
    const loop = getDeliveryTarget("silent_loop");
    const short = getDeliveryTarget("short_video");
    assert.ok(loop.safeAreaInset > short.safeAreaInset * 2);
    assert.ok(loop.safeAreaInset < 0.5, "an inset at/over 0.5 leaves no frame at all");
  });

  await t.test("every preset declares a usable master and a sane inset", () => {
    for (const preset of Object.values(DELIVERY_PRESETS)) {
      const { master, safeAreaInset, canvas } = preset.target;
      assert.ok(master.width > 0 && master.height > 0, `${preset.id} master`);
      assert.ok(safeAreaInset >= 0 && safeAreaInset < 0.5, `${preset.id} inset`);
      const landscape = master.width > master.height;
      assert.equal(landscape, canvas === "16:9", `${preset.id} master contradicts its canvas`);
    }
  });

  await t.test("fixed timing is always accompanied by a duration", () => {
    for (const preset of Object.values(DELIVERY_PRESETS)) {
      if (preset.target.timingSource !== "fixed") continue;
      assert.ok((preset.target.fixedSecondsPerItem ?? 0) > 0, `${preset.id}`);
    }
  });
});

test("script guidance", async (t) => {
  await t.test("narrated deliveries add nothing to the prompt", () => {
    assert.equal(scriptGuidance(getDeliveryTarget("short_video")), "");
    assert.equal(scriptGuidance(getDeliveryTarget("fullscreen_video")), "");
  });

  // The model's default is dual-host dialogue. Without an explicit, loud
  // instruction it keeps writing lines for hosts nobody will ever hear.
  await t.test("a silent delivery forbids spoken lines and says so first", () => {
    const g = scriptGuidance(getDeliveryTarget("silent_loop"));
    assert.match(g, /NO NARRATION/);
    assert.match(g, /visual script/i);
    assert.match(g, /Do not write spoken lines/);
  });

  await t.test("a seamless loop bans the outro and demands it close the circle", () => {
    const g = scriptGuidance(getDeliveryTarget("silent_loop"));
    assert.match(g, /LOOPS forever/);
    assert.match(g, /back into the first/);
    assert.match(g, /no sign-off, outro or call to action/);
  });

  // The reading-time budget has to come from the real per-item duration; a
  // hardcoded number would keep telling the model "3 seconds" after the preset
  // was retuned.
  await t.test("the reading budget tracks the configured duration", () => {
    const target = { ...getDeliveryTarget("silent_loop"), fixedSecondsPerItem: 7 };
    assert.match(scriptGuidance(target), /7 seconds/);
  });

  await t.test("a non-looping silent delivery omits the loop clause", () => {
    const target = { ...getDeliveryTarget("silent_loop"), loop: false as const };
    const g = scriptGuidance(target);
    assert.match(g, /NO NARRATION/);
    assert.doesNotMatch(g, /LOOPS forever/);
  });
});
