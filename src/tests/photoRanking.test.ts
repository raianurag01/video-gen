import { test } from "node:test";
import assert from "node:assert";
import fs from "fs";
import path from "path";

// ─────────────────────────────────────────────────────────────────────────────
// The stock-photo ranker.
//
// Source-level guards, because the properties that matter here are structural
// and a runtime test would need live Pexels and Gemini calls to reach them.
// Each one encodes a documented failure mode of vision models asked to choose
// between images — the kind of thing that gets "simplified" away by someone who
// does not know why it was written that way.
// ─────────────────────────────────────────────────────────────────────────────

const SRC = path.resolve(__dirname, "..");
const pexels = fs.readFileSync(path.join(SRC, "services/pexels.ts"), "utf8");

test("photo ranking", async (t) => {
  await t.test("the ranker is shown the pictures, not the captions", () => {
    // The whole point. Alt text is written by uploaders for search placement:
    // a stock portrait captioned "young woman using computer" is a perfect
    // textual match for a gaming-cafe scene and an obviously wrong picture.
    assert.match(pexels, /inlineData/, "no image is being sent to the model");

    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"));
    const body = judge.slice(0, judge.indexOf("\n}"));
    assert.ok(
      !/\balt\b/.test(body),
      "judgePhoto must decide from the image alone — alt text leaking in defeats the change"
    );
  });

  await t.test("candidates are judged one at a time, never batched", () => {
    // Presenting many images in a single prompt produces position bias:
    // proprietary models attend to the first and last few and largely ignore
    // the middle, so a photo's INDEX affects its chances more than its content.
    // Judging independently removes inter-image attention entirely, and costs
    // the same — billing is per image, not per call.
    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"));
    const sig = judge.slice(0, judge.indexOf(")"));
    assert.match(sig, /image:\s*\{/, "judgePhoto must take ONE image, not an array");
    assert.ok(
      !/images\s*:\s*Array|image\[\]/.test(sig),
      "judgePhoto takes a single image; batching reintroduces position bias"
    );
  });

  await t.test("the question is yes/no, never 'which of these'", () => {
    // "Which of these shows X?" presupposes that one of them does, and a model
    // under that framing will manufacture a justification for whatever it is
    // shown. Asking about one image in isolation leaves "no" available.
    assert.match(pexels, /VERDICT:\s*<?ACCEPT or REJECT|ACCEPT or REJECT/, "no binary verdict format");
    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"), pexels.indexOf("async function rankPhotos"));
    assert.ok(
      !/which of these|best match|pick the/i.test(judge),
      "comparative framing has crept back into the per-image prompt"
    );
  });

  await t.test("reasoning is framed negatively", () => {
    // Asking a model to explain how an image MATCHES makes the explanation an
    // anchor: having written the justification, it must then agree with itself.
    // Asking what is WRONG engages the same deliberation without committing
    // it to a yes — and asks about the PLACE rather than a checklist of nouns.
    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"), pexels.indexOf("async function rankPhotos"));
    assert.match(judge, /WRONG:/, "the what-is-wrong step is gone");
    assert.ok(
      judge.indexOf("WRONG:") < judge.indexOf("VERDICT:"),
      "the model must reason BEFORE deciding, or the reasoning cannot influence the verdict"
    );
    // It must ask what is WRONG, not what is MISSING. "Missing" reads as a
    // checklist and made the model reject six of six real gaming-cafe photos
    // for "no food visible" on a shot about cafe REVENUE.
    assert.ok(
      !/MISSING:/.test(judge),
      "checklist framing is back — it rejects correct venue photos for absent nouns"
    );
  });

  await t.test("the model is told not to require every noun in frame", () => {
    // The scene text is an abstract claim; a photograph of the venue is the
    // right picture for any claim about that venue.
    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"), pexels.indexOf("async function rankPhotos"));
    assert.ok(
      /contains every noun/.test(judge) && /Do NOT check/.test(judge),
      "the anti-checklist instruction is gone"
    );
  });

  await t.test("worked examples are not all rejections", () => {
    // Three of four examples ending in REJECT biased the model toward refusing
    // everything. Accepts and rejects must both be represented.
    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"), pexels.indexOf("async function rankPhotos"));
    const accepts = (judge.match(/-> ACCEPT/g) || []).length;
    const rejects = (judge.match(/-> REJECT/g) || []).length;
    assert.ok(accepts >= 2, `only ${accepts} ACCEPT examples — the model will over-reject`);
    assert.ok(rejects >= 2, `only ${rejects} REJECT examples — the model will over-accept`);
  });

  await t.test("no decision is gated on a self-reported confidence score", () => {
    // A model's stated certainty tracks its fluency, not its correctness.
    // Thresholding on it adds a number that looks like rigour and is not.
    const judge = pexels.slice(pexels.indexOf("async function judgePhoto"), pexels.indexOf("async function rankPhotos"));
    assert.ok(
      !/confidence/i.test(judge),
      "confidence scoring is back — it does not correlate with correctness"
    );
  });

  await t.test("alt-text is the default; the visual ranker is opt-in", () => {
    // Not a preference — a measurement. On twelve held-out scenes never used
    // for tuning, alt-text scored 9/12 and the visual ranker 8/12, McNemar
    // p = 1.0. The visual path stays reachable because it is 6/6 on shots whose
    // subject is not in any stock library, where alt text is 0/6.
    const rank = pexels.slice(pexels.indexOf("async function rankPhotos"));
    const body = rank.slice(0, rank.indexOf("\n}"));
    assert.match(body, /STOCK_RANKER === "visual"/, "the opt-in flag is gone");
    assert.ok(
      body.indexOf("STOCK_RANKER") < body.indexOf("return rankByAltText"),
      "the flag must be checked before the default path"
    );
    // Guard the default itself: removing the condition would silently switch
    // every render onto the path that measured worse.
    assert.ok(
      /if \(process\.env\.STOCK_RANKER/.test(body),
      "the visual path must stay behind a condition, not become unconditional"
    );
  });

  await t.test("rejecting every candidate is a real answer, not a failure", () => {
    // Distinct outcomes: "we looked at fifteen photos and none show the
    // subject" routes to generation; "we could not fetch anything" degrades to
    // the old alt-text path. Collapsing them would either escalate every scene
    // into paid generation or silently ship wrong pictures.
    assert.match(pexels, /return NO_ACCEPTABLE_PHOTO;/, "the reject-all path is gone");
    assert.match(pexels, /const described = photos/, "the alt-text ranker is gone");
    // Both rankers must stay individually callable — that is what lets the
    // benchmark measure them against identical cached candidates.
    assert.match(pexels, /export async function rankByImage/, "rankByImage must stay exported for the benchmark");
    assert.match(pexels, /export async function rankByAltText/, "rankByAltText must stay exported for the benchmark");
  });

  await t.test("ranking resolution is not throttled to tiny", () => {
    // Measured against the API: an image bills at a flat 258 tokens from
    // 280x186 up to 3000x2000. Two research reports claimed anything above
    // 384px multiplies the cost several-fold; it does not. Since resolution is
    // free, the ranker gets a rendition it can actually judge from.
    const picker = pexels.slice(pexels.indexOf("function pickRankingUrl"));
    const body = picker.slice(0, picker.indexOf("\n}"));
    assert.ok(
      body.indexOf("src.large") < body.indexOf("src.tiny"),
      "the ranker should prefer a large rendition; resolution costs nothing"
    );
  });
});
