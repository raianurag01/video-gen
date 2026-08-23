import test from "node:test";
import assert from "node:assert/strict";
import { buildManifest, creditLine, renderCredits, type AssetRecord } from "../pipeline/provenance";
import { MUSIC_BED, MUSIC_GAIN_RANGE, musicVolumeFor } from "../services/videoRenderer";

const stock: AssetRecord = {
  role: "scene 1", file: "pexels_7862507.jpg",
  origin: { kind: "stock", provider: "pexels", id: 7862507, photographer: "Alena Darmel",
            sourceUrl: "https://www.pexels.com/photo/7862507/", description: "gaming cafe" },
};
const generated: AssetRecord = {
  role: "scene 2", file: "photo_ab12.png",
  origin: { kind: "generated", provider: "gemini", model: "gemini-2.5-flash-image", prompt: "kitchen display" },
};
const narration: AssetRecord = {
  role: "narration", file: "voiceover_scenes/",
  origin: { kind: "narration", provider: "elevenlabs", voiceId: "IKne3meq5aSn9XLyUdCD" },
};

test("the manifest records facts", async (t) => {
  await t.test("it keeps what is needed to trace a photograph back", () => {
    const m = buildManifest("d1", "Gaming cafes", [stock]);
    const o = m.assets[0].origin as Extract<AssetRecord["origin"], { kind: "stock" }>;
    assert.equal(o.id, 7862507);
    assert.equal(o.photographer, "Alena Darmel");
    assert.match(o.sourceUrl, /pexels\.com/);
  });

  await t.test("one licence entry per source, not per asset", () => {
    const m = buildManifest("d1", "t", [stock, { ...stock, role: "scene 3" }, generated]);
    assert.equal(m.licences.length, 2, JSON.stringify(m.licences.map((l) => l.source)));
  });

  // This is the line the whole module exists to hold: it must not claim
  // anything is cleared, because that depends on a plan this code cannot see.
  await t.test("it never asserts that anything is cleared for use", () => {
    const text = renderCredits(buildManifest("d1", "t", [stock, generated, narration]));
    // Only AFFIRMATIVE claims are forbidden. The closing disclaimer says the
    // file "does not certify that the video is cleared for any particular use",
    // which contains the same words while asserting the opposite — so lines
    // that negate are excluded rather than the phrase being banned outright.
    const claims = text
      .split("\n")
      .filter((l) => /cleared for|safe to publish|you own|royalty[- ]free/i.test(l))
      .filter((l) => !/\bnot\b|\bdoes not\b|\bcannot\b/i.test(l));
    assert.deepEqual(claims, [], `manifest asserts clearance: ${claims.join(" | ")}`);
    assert.match(text, /not legal advice/i);
  });

  // ElevenLabs commercial rights vary by tier, which is exactly the thing that
  // caught this account out on cloned voices.
  await t.test("a synthesised voice raises the plan question", () => {
    const m = buildManifest("d1", "t", [narration]);
    assert.ok(m.verifyYourself.some((v) => /plan|tier/i.test(v)), m.verifyYourself.join(" | "));
  });

  await t.test("generated imagery raises the recognisable-content question", () => {
    const m = buildManifest("d1", "t", [generated]);
    assert.ok(m.verifyYourself.some((v) => /logo|face|landmark/i.test(v)));
  });

  // The risk that is not about copyright at all, and the likeliest to cost
  // money — so it is stated on every manifest, whatever the assets were.
  await t.test("the platform policy warning is always present", () => {
    for (const assets of [[stock], [generated], []]) {
      const m = buildManifest("d1", "t", assets);
      assert.ok(m.verifyYourself.some((v) => /mass-produced|inauthentic/i.test(v)));
    }
  });

  await t.test("an empty video still produces a valid manifest", () => {
    const m = buildManifest("d1", "t", []);
    assert.deepEqual(m.assets, []);
    assert.doesNotThrow(() => renderCredits(m));
  });
});

test("credit lines", async (t) => {
  await t.test("a photograph credits its photographer and links the source", () => {
    const line = creditLine(stock)!;
    assert.match(line, /Alena Darmel/);
    assert.match(line, /pexels\.com/);
  });

  await t.test("an unknown photographer does not produce a blank credit", () => {
    const line = creditLine({ ...stock, origin: { ...stock.origin, photographer: "" } as never })!;
    assert.match(line, /unknown/);
  });

  await t.test("an upload has nothing to credit", () => {
    assert.equal(creditLine({ role: "scene 1", file: "mine.jpg", origin: { kind: "upload" } }), null);
  });
});

test("music level", async (t) => {
  await t.test("the default is the measured bed", () => {
    assert.equal(musicVolumeFor(0), MUSIC_BED);
  });

  // The old default was 0.6, which measured at -0.4 dB separation against a
  // real narration clip — the music was as loud as the voice.
  await t.test("the bed sits where speech-over-music wants it", () => {
    assert.ok(MUSIC_BED <= 0.1, `${MUSIC_BED} is loud enough to fight the narration`);
    assert.ok(MUSIC_BED >= 0.03, `${MUSIC_BED} is so quiet the score is pointless`);
  });

  // Decibels are logarithmic: -6 dB is about half, +6 about double.
  await t.test("the scale is decibels, not a linear percentage", () => {
    assert.ok(Math.abs(musicVolumeFor(-6) - MUSIC_BED / 2) < 0.005, String(musicVolumeFor(-6)));
    assert.ok(Math.abs(musicVolumeFor(6) - MUSIC_BED * 2) < 0.01, String(musicVolumeFor(6)));
  });

  // A score loud enough to fight the voice is never what anyone wanted, so the
  // control is bounded rather than free.
  await t.test("it is clamped at both ends", () => {
    assert.equal(musicVolumeFor(-99), musicVolumeFor(MUSIC_GAIN_RANGE.min));
    assert.equal(musicVolumeFor(99), musicVolumeFor(MUSIC_GAIN_RANGE.max));
  });

  await t.test("a missing or nonsense value falls back to the default", () => {
    assert.equal(musicVolumeFor(undefined as unknown as number), MUSIC_BED);
    assert.equal(musicVolumeFor(NaN), MUSIC_BED);
  });

  await t.test("louder is always louder", () => {
    assert.ok(musicVolumeFor(-6) < musicVolumeFor(0));
    assert.ok(musicVolumeFor(0) < musicVolumeFor(4));
  });
});
