import test from "node:test";
import assert from "node:assert/strict";
import { alignScriptWords, buildCaptionCues, toVtt } from "../pipeline/chapterCaptions";
import type { TranscriptWord } from "../pipeline/transcript";

const heard = (...entries: Array<[string, number, number]>): TranscriptWord[] =>
  entries.map(([text, start, end]) => ({ text, start, end }));

test("chapterCaptions — script text keeps its own spelling but takes heard timings", () => {
  const tokens = alignScriptWords(
    ["Write D-E-A-L-E-R vertically."],
    heard(["write", 0.1, 0.4], ["dealer", 0.5, 1.2], ["vertically", 1.3, 2.0])
  );
  assert.deepEqual(tokens.map((t) => [t.text, t.start, t.end]), [
    ["Write", 0.1, 0.4],
    ["D-E-A-L-E-R", 0.5, 1.2],
    ["vertically.", 1.3, 2.0],
  ]);
});

test("chapterCaptions — a compound matches several heard words", () => {
  const tokens = alignScriptWords(
    ["The SIX-LETTER word"],
    heard(["the", 0, 0.2], ["six", 0.3, 0.5], ["letter", 0.5, 0.9], ["word", 1.0, 1.3])
  );
  assert.deepEqual(tokens[1], { text: "SIX-LETTER", start: 0.3, end: 0.9, sceneStart: false });
  assert.equal(tokens[2].start, 1.0);
});

test("chapterCaptions — misheard words are spread across the gap, not dropped", () => {
  const tokens = alignScriptWords(
    ["Debit goes left always"],
    heard(["debit", 0, 0.5], ["gozz", 0.6, 0.9], ["lefft", 1.0, 1.3], ["always", 1.4, 2.0])
  );
  assert.equal(tokens[1].start, 0.5);
  assert.equal(tokens[2].end, 1.4);
  assert.ok((tokens[1].end as number) <= (tokens[2].start as number) + 1e-9);
});

test("chapterCaptions — cues break at sentences and scene boundaries, and do not overlap", () => {
  const cues = buildCaptionCues(
    ["Assets go up. Liabilities go down", "New scene here."],
    heard(
      ["assets", 0, 0.4], ["go", 0.4, 0.6], ["up", 0.6, 1.0],
      ["liabilities", 1.2, 1.9], ["go", 1.9, 2.1], ["down", 2.1, 2.6],
      ["new", 3.0, 3.3], ["scene", 3.3, 3.7], ["here", 3.7, 4.2]
    )
  );
  assert.deepEqual(cues, [
    { start: 0, end: 1, text: "Assets go up." },
    { start: 1.2, end: 2.6, text: "Liabilities go down" },
    { start: 3, end: 4.2, text: "New scene here." },
  ]);
});

test("chapterCaptions — abbreviations like Dr. and Cr. do not end a caption", () => {
  const cues = buildCaptionCues(
    ["Dr. for Debit goes left, and Cr. for Credit goes right. Done."],
    heard(
      ["dr", 0, 0.3], ["for", 0.3, 0.5], ["debit", 0.5, 0.9], ["goes", 0.9, 1.1], ["left", 1.1, 1.4],
      ["and", 1.5, 1.7], ["cr", 1.7, 2.0], ["for", 2.0, 2.2], ["credit", 2.2, 2.6], ["goes", 2.6, 2.8],
      ["right", 2.8, 3.2], ["done", 3.5, 3.9]
    )
  );
  assert.deepEqual(cues.map((c) => c.text), [
    "Dr. for Debit goes left, and Cr. for Credit goes right.",
    "Done.",
  ]);
});

test("chapterCaptions — a long sentence does not strand a short tail", () => {
  const words = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen fixes it?".split(" ");
  const cues = buildCaptionCues(
    [words.join(" ")],
    heard(...words.map((w, i): [string, number, number] => [w.replace("?", ""), i * 0.25, i * 0.25 + 0.2]))
  );
  assert.equal(cues.length, 1);
  assert.ok(cues[0].text.endsWith("fixes it?"));
});

test("chapterCaptions — VTT output is well-formed", () => {
  const vtt = toVtt([{ start: 61.5, end: 63.25, text: "A --> B" }]);
  assert.equal(vtt, "WEBVTT\n\n1\n00:01:01.500 --> 00:01:03.250\nA -> B\n");
});
