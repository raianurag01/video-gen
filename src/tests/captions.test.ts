import test from "node:test";
import assert from "node:assert/strict";
import {
  assTime, buildAss, captionStyleFor, charsPerLine, escapeAss,
  MAX_LINES_ON_SCREEN, wordsFromCharacterAlignment, wrapWords,
} from "../pipeline/captions";

const S = captionStyleFor(1080, 1920);
const WIDE = captionStyleFor(1080, 1920, { maxCharsPerLine: 40 });
const w = (text: string, start: number, end: number) => ({ text, start, end });
const dialogue = (ass: string | null) => (ass ?? "").split("\n").filter((l) => l.startsWith("Dialogue:"));

test("ASS timing", async (t) => {
  await t.test("formats as H:MM:SS.cc, in centiseconds not milliseconds", () => {
    assert.equal(assTime(0), "0:00:00.00");
    assert.equal(assTime(1.5), "0:00:01.50");
    assert.equal(assTime(65.25), "0:01:05.25");
  });

  // Rounding up from .999 carries to 100 centiseconds, which is not a legal
  // value and makes libass reject the line silently.
  await t.test("a carry never produces .100", () => {
    assert.equal(assTime(1.999), "0:00:02.00");
    assert.ok(!assTime(1.999).includes(".100"));
  });

  await t.test("negative time clamps rather than emitting nonsense", () => {
    assert.equal(assTime(-5), "0:00:00.00");
  });
});

test("escaping", async (t) => {
  // A brace opens an override block, so an unescaped one eats the rest of the
  // line — the caption just vanishes from the video rather than erroring.
  await t.test("braces are neutralised", () => {
    const out = escapeAss("a {b} c");
    assert.ok(out.includes(String.fromCharCode(92) + "{"), out);
    assert.ok(out.includes(String.fromCharCode(92) + "}"), out);
  });

  await t.test("a backslash is doubled, so it cannot start a tag", () => {
    const bs = String.fromCharCode(92);
    assert.equal(escapeAss("a" + bs + "b"), "a" + bs + bs + "b");
  });

  await t.test("newlines become the ASS line break", () => {
    assert.equal(escapeAss("one\ntwo"), "one" + String.fromCharCode(92) + "Ntwo");
  });
});

test("line length", async (t) => {
  // A fixed limit cannot be right at two resolutions. 26 was tried first, and
  // at a 105px font in a 1080-wide frame that line ran off both edges.
  await t.test("it is derived from geometry, not fixed", () => {
    assert.notEqual(charsPerLine(1080, 1920, 0.055, 0.08), charsPerLine(1920, 1080, 0.055, 0.08));
    assert.ok(charsPerLine(1080, 1920, 0.055, 0.08) < 20, "portrait fits few characters at this size");
    assert.ok(charsPerLine(1920, 1080, 0.055, 0.08) > 40, "landscape fits many more");
  });

  await t.test("a bigger font means fewer characters", () => {
    assert.ok(charsPerLine(1080, 1920, 0.09, 0.08) < charsPerLine(1080, 1920, 0.04, 0.08));
  });

  await t.test("there is always room for something", () => {
    assert.ok(charsPerLine(200, 200, 0.5, 0.4) >= 8);
  });

  await t.test("wrapping never exceeds the limit unless one word does", () => {
    for (const line of wrapWords("the quick brown fox jumps over the lazy dog".split(" "), 12)) {
      assert.ok(line.join(" ").length <= 12 || line.length === 1, line.join(" "));
    }
  });

  await t.test("a single over-long word gets its own line rather than being dropped", () => {
    const lines = wrapWords(["a", "supercalifragilistic", "b"], 8);
    assert.deepEqual(lines.map((l) => l.join(" ")), ["a", "supercalifragilistic", "b"]);
  });
});

test("building the subtitle", async (t) => {
  await t.test("nothing to say means no file, so the filter can be skipped", () => {
    assert.equal(buildAss({ text: "   " }, 3, S), null);
  });

  // libass scales everything from PlayRes. A mismatch with the render silently
  // draws the type at the wrong size rather than failing.
  await t.test("the play resolution matches the render", () => {
    const ass = buildAss({ text: "hello" }, 3, S)!;
    assert.ok(ass.includes("PlayResX: 1080"));
    assert.ok(ass.includes("PlayResY: 1920"));
  });

  // Belt and braces: the character estimate sizes lines for karaoke grouping,
  // and libass wrapping catches anything it underestimates so a long word can
  // never push text off the edge.
  await t.test("libass is allowed to wrap as well", () => {
    assert.ok(buildAss({ text: "hello" }, 3, S)!.includes("WrapStyle: 0"));
  });

  await t.test("a short untimed caption holds for the whole shot", () => {
    const lines = dialogue(buildAss({ text: "hello there" }, 3, WIDE));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith("Dialogue: 0,0:00:00.00,0:00:03.00"), lines[0]);
    assert.ok(!lines[0].includes("k}"), "no karaoke without timings");
  });

  // Showing everything at once produced a five-line block over a three-second
  // shot, covering the very picture it was captioning.
  await t.test("a long untimed caption is paced, never dumped all at once", () => {
    const lines = dialogue(
      buildAss({ text: "How do gaming cafes survive charging almost nothing for PC time?" }, 3, S)
    );
    assert.ok(lines.length >= 3, `expected several chunks, got ${lines.length}`);
    for (const l of lines) {
      const body = l.split(",,")[1] ?? "";
      const shown = body.split(String.fromCharCode(92) + "N").length;
      assert.ok(shown <= MAX_LINES_ON_SCREEN, `${shown} lines on screen at once: ${l}`);
    }
  });

  await t.test("the paced chunks cover the shot exactly, with no gap or overrun", () => {
    const lines = dialogue(buildAss({ text: "one two three four five six seven eight nine ten" }, 4, S));
    assert.ok(lines[0].includes("0:00:00.00"), lines[0]);
    assert.ok(lines[lines.length - 1].includes("0:00:04.00"), lines[lines.length - 1]);
  });

  // \k is the duration of the syllable that FOLLOWS, and libass accumulates
  // them. Emitting an offset instead makes the highlight accelerate away from
  // the voice.
  await t.test("word timings become per-word karaoke durations", () => {
    const line = dialogue(
      buildAss({ text: "one two", words: [w("one", 0, 0.5), w("two", 0.5, 1.2)] }, 2, WIDE)
    )[0];
    assert.ok(line.includes("k50}one"), line);
    assert.ok(line.includes("k70}two"), line);
  });

  // A line begins at its own first word, so leading silence needs no hold — it
  // simply is not shown yet.
  await t.test("a line starts at its first word rather than at zero", () => {
    const line = dialogue(buildAss({ text: "late", words: [w("late", 0.8, 1.2)] }, 2, WIDE))[0];
    assert.ok(line.startsWith("Dialogue: 0,0:00:00.80,0:00:01.20"), line);
    assert.ok(line.includes("k40}late"), line);
  });

  // A pause BETWEEN words does need one: without it the highlight would race
  // ahead of the voice and finish the line early.
  await t.test("a pause between words is held, not absorbed", () => {
    const line = dialogue(
      buildAss({ text: "one two", words: [w("one", 0, 0.3), w("two", 0.9, 1.3)] }, 2, WIDE)
    )[0];
    assert.ok(line.includes("k30}one"), line);
    assert.ok(line.includes("k60}"), `expected a 0.6s hold: ${line}`);
    assert.ok(line.includes("k40}two"), line);
  });

  await t.test("timings are clamped to the segment", () => {
    const line = dialogue(buildAss({ text: "over", words: [w("over", 0, 99)] }, 3, WIDE))[0];
    assert.ok(line.includes("0:00:03.00"), line);
    assert.ok(!line.includes("0:01:39"), line);
  });

  await t.test("long captions split into several dialogue lines", () => {
    const words = "alpha bravo charlie delta echo foxtrot golf hotel"
      .split(" ")
      .map((x, i) => w(x, i * 0.3, i * 0.3 + 0.3));
    const ass = buildAss({ text: words.map((x) => x.text).join(" "), words }, 3, S);
    assert.ok(dialogue(ass).length > 1);
  });
});

test("character alignment to words", async (t) => {
  const chars = ["h", "i", " ", "y", "o", "u"];
  const starts = [0, 0.1, 0.2, 0.3, 0.4, 0.5];
  const ends = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6];

  // ElevenLabs times every CHARACTER including the spaces; a caption highlights
  // words, so they have to be grouped.
  await t.test("characters group into words spanning first start to last end", () => {
    assert.deepEqual(wordsFromCharacterAlignment(chars, starts, ends), [
      { text: "hi", start: 0, end: 0.2 },
      { text: "you", start: 0.3, end: 0.6 },
    ]);
  });

  // Alignment is relative to its own audio clip, which does not necessarily
  // begin where the segment does.
  await t.test("the offset rebases onto the segment and never goes negative", () => {
    const out = wordsFromCharacterAlignment(chars, starts, ends, 0.3);
    assert.equal(out.length, 2);
    assert.ok(out.every((x) => x.start >= 0 && x.end >= 0), JSON.stringify(out));
    assert.ok(Math.abs(out[1].end - 0.3) < 1e-9, JSON.stringify(out[1]));
  });

  await t.test("an empty alignment yields nothing rather than throwing", () => {
    assert.deepEqual(wordsFromCharacterAlignment([], [], []), []);
  });

  // A word ending before it starts makes libass drop the whole line, taking the
  // readable words with it.
  await t.test("impossible spans are discarded, not emitted", () => {
    assert.deepEqual(wordsFromCharacterAlignment(["x"], [5], [1]), []);
  });
});
