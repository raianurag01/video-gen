import { test } from "node:test";
import assert from "node:assert";
import {
  normalizeElevenLabsTranscript,
  findPhrase,
  sentenceBoundaries,
  snapToBoundary,
  findSilences,
  resolveTimecode,
  speakerTurns,
  type Transcript,
} from "../pipeline/transcript";

/** Builds a transcript from "word@start-end" tuples, 1 word per 0.5s by default. */
function build(words: Array<[string, number, number, string?]>): Transcript {
  return {
    text: words.map((w) => w[0]).join(" "),
    words: words.map(([text, start, end, speaker]) => ({
      text,
      start,
      end,
      ...(speaker ? { speaker } : {}),
    })),
    durationSeconds: words.length ? words[words.length - 1][2] : 0,
  };
}

const SAMPLE = build([
  ["So", 0.0, 0.2],
  ["the", 0.2, 0.4],
  ["pricing", 0.4, 0.9],
  ["change", 0.9, 1.4],
  ["happened.", 1.4, 2.0],
  // 0.8s pause here
  ["Nobody", 2.8, 3.3],
  ["saw", 3.3, 3.6],
  ["it", 3.6, 3.8],
  ["coming!", 3.8, 4.4],
]);

test("ElevenLabs normalization", async (t) => {
  await t.test("drops spacing entries and keeps words with their speakers", () => {
    const tr = normalizeElevenLabsTranscript({
      text: "hello world",
      language_code: "en",
      words: [
        { text: "hello", start: 0, end: 0.5, type: "word", speaker_id: "speaker_0" },
        { text: " ", start: 0.5, end: 0.5, type: "spacing" },
        { text: "world", start: 0.5, end: 1.0, type: "word", speaker_id: "speaker_1" },
      ],
    });
    assert.deepStrictEqual(tr.words.map((w) => w.text), ["hello", "world"]);
    assert.deepStrictEqual(tr.words.map((w) => w.speaker), ["speaker_0", "speaker_1"]);
    assert.strictEqual(tr.language, "en");
    assert.strictEqual(tr.durationSeconds, 1.0);
  });

  await t.test("survives a response with no words at all", () => {
    const tr = normalizeElevenLabsTranscript({});
    assert.deepStrictEqual(tr.words, []);
    assert.strictEqual(tr.durationSeconds, 0);
  });
});

test("phrase lookup", async (t) => {
  await t.test("finds a multi-word phrase and reports its span", () => {
    const m = findPhrase(SAMPLE, "pricing change");
    assert.ok(m);
    assert.strictEqual(m.start, 0.4);
    assert.strictEqual(m.end, 1.4);
    assert.strictEqual(m.text, "pricing change");
  });

  await t.test("ignores casing and punctuation on both sides", () => {
    // "happened." in the transcript, "Happened" in the query.
    assert.ok(findPhrase(SAMPLE, "Happened"));
    assert.ok(findPhrase(SAMPLE, "coming"));
    assert.ok(findPhrase(SAMPLE, "NOBODY SAW IT"));
  });

  await t.test("returns null rather than a near miss", () => {
    assert.strictEqual(findPhrase(SAMPLE, "pricing increase"), null);
    assert.strictEqual(findPhrase(SAMPLE, ""), null);
  });

  await t.test("fromSeconds finds the later occurrence", () => {
    const twice = build([
      ["go", 0, 0.4], ["now", 0.4, 0.8],
      ["then", 1.0, 1.4], ["go", 2.0, 2.4], ["now", 2.4, 2.8],
    ]);
    assert.strictEqual(findPhrase(twice, "go now")!.start, 0);
    assert.strictEqual(findPhrase(twice, "go now", 1.5)!.start, 2.0);
  });
});

test("boundaries and silences", async (t) => {
  await t.test("terminal punctuation and long pauses both create boundaries", () => {
    const b = sentenceBoundaries(SAMPLE);
    // After "happened." there is both terminal punctuation and a 0.8s gap.
    assert.ok(b.some((x) => x > 2.0 && x < 2.9), `expected a boundary in the pause, got ${b}`);
    // The final word ends the transcript.
    assert.ok(b.includes(4.4));
  });

  await t.test("a boundary lands inside the pause, not on the word end", () => {
    const b = sentenceBoundaries(SAMPLE).filter((x) => x > 2.0 && x < 2.9);
    assert.ok(b[0] > 2.0, "boundary should sit after the last word ends");
    assert.ok(b[0] <= 2.8, "boundary should not overrun the next word");
  });

  await t.test("snapping pulls a nearby time onto a boundary, but not a far one", () => {
    const b = [2.4, 10.0];
    assert.strictEqual(snapToBoundary(b, 2.5), 2.4);
    assert.strictEqual(snapToBoundary(b, 5.0, 1.0), 5.0);
  });

  await t.test("silences report the gap between words", () => {
    const s = findSilences(SAMPLE, 0.5);
    assert.strictEqual(s.length, 1);
    assert.strictEqual(s[0].start, 2.0);
    assert.strictEqual(s[0].end, 2.8);
    assert.strictEqual(s[0].duration, 0.8);
  });
});

test("semantic timecodes — the agent-facing bit", async (t) => {
  await t.test("'after he mentions pricing' resolves to a number", () => {
    const r = resolveTimecode(SAMPLE, { after: "pricing change", snap: false });
    assert.strictEqual(r.seconds, 1.4);
    assert.strictEqual(r.basis, "after-phrase");
    assert.strictEqual(r.matchedText, "pricing change");
  });

  await t.test("'before' lands at the phrase start", () => {
    const r = resolveTimecode(SAMPLE, { before: "Nobody", snap: false });
    assert.strictEqual(r.seconds, 2.8);
    assert.strictEqual(r.basis, "before-phrase");
  });

  await t.test("snapping moves the cut to a clean boundary", () => {
    const loose = resolveTimecode(SAMPLE, { after: "happened", snap: false });
    const snapped = resolveTimecode(SAMPLE, { after: "happened", snap: true });
    assert.strictEqual(loose.seconds, 2.0);
    assert.ok(snapped.seconds > 2.0, "snapped cut should move into the pause");
  });

  await t.test("an explicit time passes through", () => {
    assert.strictEqual(resolveTimecode(SAMPLE, { at: 3.0, snap: false }).basis, "explicit");
  });

  await t.test("a missing phrase throws instead of guessing a timecode", () => {
    assert.throws(
      () => resolveTimecode(SAMPLE, { after: "quarterly earnings", snap: true }),
      /phrase not found/
    );
  });

  await t.test("an empty spec is rejected", () => {
    assert.throws(() => resolveTimecode(SAMPLE, { snap: true }), /needs one of/);
  });
});

test("speaker turns", async (t) => {
  await t.test("merges contiguous words by the same speaker", () => {
    const tr = build([
      ["hi", 0, 0.3, "a"],
      ["there", 0.3, 0.7, "a"],
      ["hello", 1.0, 1.4, "b"],
      ["again", 1.4, 1.8, "a"],
    ]);
    const turns = speakerTurns(tr);
    assert.deepStrictEqual(turns.map((x) => x.speaker), ["a", "b", "a"]);
    assert.strictEqual(turns[0].text, "hi there");
    assert.strictEqual(turns[0].end, 0.7);
  });

  await t.test("undiarized transcripts collapse into one turn", () => {
    assert.strictEqual(speakerTurns(SAMPLE).length, 1);
    assert.strictEqual(speakerTurns(SAMPLE)[0].speaker, "unknown");
  });
});

test("xAI normalization", async (t) => {
  const { normalizeXaiTranscript } = await import("../pipeline/transcript");

  await t.test("reads the flat word list xAI returns", () => {
    const tr = normalizeXaiTranscript({
      text: "hello world", language: "en", duration: 2.0,
      words: [{ text: "hello", start: 0.1, end: 0.5 }, { text: "world", start: 0.6, end: 1.2 }],
    });
    assert.deepStrictEqual(tr.words.map((w) => w.text), ["hello", "world"]);
    assert.strictEqual(tr.language, "en");
  });

  await t.test("ignores a wildly implausible reported duration", () => {
    // Observed live: a 341s file came back claiming 521.1s while the word
    // timings were correct. Trusting it would let a clip be cut past the end
    // of the media.
    const tr = normalizeXaiTranscript({
      text: "x", duration: 521.1,
      words: [{ text: "x", start: 1, end: 338.3 }],
    });
    assert.strictEqual(tr.durationSeconds, 338.3);
  });

  await t.test("keeps a plausible reported duration, which may include trailing silence", () => {
    const tr = normalizeXaiTranscript({
      text: "x", duration: 12,
      words: [{ text: "x", start: 1, end: 10 }],
    });
    assert.strictEqual(tr.durationSeconds, 12);
  });

  await t.test("survives a response with no words", () => {
    const tr = normalizeXaiTranscript({ text: "", duration: 3.03, words: [] });
    assert.deepStrictEqual(tr.words, []);
    assert.strictEqual(tr.durationSeconds, 3.03);
  });
});

test("non-Latin scripts", async (t) => {
  const hindi = build([
    ["नौकरी", 1.0, 1.5],
    ["के", 1.5, 1.7],
    ["लिए", 1.7, 2.0],
    ["आउट", 2.0, 2.4],
    ["थोड़ी", 2.4, 2.8],
    ["ना", 2.8, 3.0],
    ["होंगे", 3.0, 3.5],
  ]);

  await t.test("finds a Hindi phrase", () => {
    // Before the tokenizer was made unicode-aware, every Devanagari word
    // normalised to "" and this returned null while reporting no error.
    const m = findPhrase(hindi, "नौकरी के लिए");
    assert.ok(m, "Hindi phrase lookup returned nothing");
    assert.strictEqual(m.start, 1.0);
    assert.strictEqual(m.end, 2.0);
  });

  await t.test("resolves a Hindi semantic timecode", () => {
    const r = resolveTimecode(hindi, { after: "नौकरी", snap: false });
    assert.strictEqual(r.seconds, 1.5);
  });

  await t.test("still matches when punctuation differs", () => {
    const withPunct = build([["नौकरी,", 1.0, 1.5], ["के", 1.5, 1.7]]);
    assert.ok(findPhrase(withPunct, "नौकरी के"));
  });

  await t.test("does not regress Latin matching", () => {
    assert.ok(findPhrase(SAMPLE, "pricing change"));
  });
});
