import { test } from "node:test";
import assert from "node:assert";
import {
  buildVoiceSettings,
  resolveDeliveryProfile,
  DELIVERY_PROFILES,
} from "../core/ttsProsody";

// Guards the settings sent to ElevenLabs. These are upstream of every
// downstream audio decision: no EQ or compression repairs a read that was
// synthesised unstable and over-emoted, so a regression here is invisible in
// the filter graph and audible in the video.

test("delivery profiles", async (t) => {
  await t.test("objective never carries style", () => {
    // The whole point of the profile. Any style at all reintroduces the
    // emotional spikes it exists to avoid.
    assert.equal(DELIVERY_PROFILES.objective.style, 0);
    const s = buildVoiceSettings(undefined, "host_A", true);
    process.env.VOICE_DELIVERY_PROFILE = "objective";
    const objective = buildVoiceSettings("Kallaway", "host_A", true);
    delete process.env.VOICE_DELIVERY_PROFILE;
    assert.equal(objective.style, 0, "edge-scene nudge must not add style on objective");
    assert.ok(s.style >= 0);
  });

  await t.test("stability rises as profiles get more objective", () => {
    assert.ok(
      DELIVERY_PROFILES.objective.stability >
        DELIVERY_PROFILES.balanced.stability &&
        DELIVERY_PROFILES.balanced.stability >
          DELIVERY_PROFILES.expressive.stability,
      "profiles must be ordered by stability"
    );
    assert.ok(
      DELIVERY_PROFILES.objective.style < DELIVERY_PROFILES.expressive.style,
      "profiles must be inversely ordered by style"
    );
  });

  await t.test("no framework runs at the old over-styled settings", () => {
    // Every framework used to land between style 0.40 and 0.60 with stability
    // as low as 0.30. That combination is what this change exists to end.
    for (const fw of ["Kallaway", "Parveen Kumar", "AniThing", undefined]) {
      const s = buildVoiceSettings(fw, "host_A", false);
      assert.ok(s.stability >= 0.40, `${fw}: stability ${s.stability} is back in the unstable band`);
      assert.ok(s.style <= 0.40, `${fw}: style ${s.style} is back in the over-emoted band`);
    }
  });

  await t.test("host_B is distinguished without becoming a different production", () => {
    const a = buildVoiceSettings("Parveen Kumar", "host_A", false);
    const b = buildVoiceSettings("Parveen Kumar", "host_B", false);
    assert.notDeepEqual(a, b, "hosts must differ at all");
    // The old code swung stability by 0.30. Broadcast practice separates two
    // voices with EQ and compressor timing, not by giving one a different
    // synthesis character.
    assert.ok(
      Math.abs(a.stability - b.stability) <= 0.15,
      `host split of ${Math.abs(a.stability - b.stability)} is too wide`
    );
  });

  await t.test("edge scenes are nudged, not switched into another profile", () => {
    const mid = buildVoiceSettings("Kallaway", "host_A", false);
    const edge = buildVoiceSettings("Kallaway", "host_A", true);
    assert.notDeepEqual(mid, edge, "edge scenes should differ from the steady state");
    assert.ok(edge.stability < mid.stability, "edge scenes get more inflection");
    assert.ok(
      mid.stability - edge.stability <= 0.15,
      "an edge scene must stay in the same delivery character"
    );
  });

  await t.test("the environment override wins over the framework mapping", () => {
    process.env.VOICE_DELIVERY_PROFILE = "objective";
    assert.equal(resolveDeliveryProfile("Kallaway"), "objective");
    process.env.VOICE_DELIVERY_PROFILE = "nonsense";
    assert.notEqual(resolveDeliveryProfile("Kallaway"), "nonsense" as never);
    delete process.env.VOICE_DELIVERY_PROFILE;
  });

  await t.test("every value stays inside the API's legal range", () => {
    for (const fw of ["Kallaway", "Parveen Kumar", "AniThing", undefined]) {
      for (const host of ["host_A", "host_B"]) {
        for (const edge of [true, false]) {
          const s = buildVoiceSettings(fw, host, edge);
          for (const [k, v] of Object.entries(s)) {
            if (typeof v !== "number") continue;
            assert.ok(v >= 0 && v <= 1, `${fw}/${host}/${edge}: ${k}=${v} out of range`);
          }
        }
      }
    }
  });
});
