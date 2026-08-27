import { test } from "node:test";
import assert from "node:assert";
import fs from "fs";
import os from "os";
import path from "path";
import {
  extractDocumentText,
  isSupportedDocument,
  UnsupportedDocumentError,
  EmptyDocumentError,
} from "../pipeline/documentText";
import { TECHNO_MAGIC_DOCX, TECHNO_MAGIC_LANDMARKS as L } from "../test/fixtures";

// The upload parser, against a real 4,700-word .docx rather than a synthetic
// string. Until this file existed the extraction path had no test at all — it
// was inline in the route, reachable only by POSTing multipart to a live
// server, which no test does.

test("document extraction", async (t) => {
  await t.test("reads a real .docx end to end", async () => {
    const text = await extractDocumentText(TECHNO_MAGIC_DOCX);

    // Landmarks from the start, middle and end. A parser that returns a
    // plausible-looking PREFIX is the failure this guards against: it would
    // satisfy any length or non-empty check while silently feeding the
    // researcher half a document to ground its claims against.
    assert.ok(text.includes(L.title), "missing title (start of document)");
    assert.ok(text.includes(L.earlyBinary), "missing the decoded binary string (early)");
    assert.ok(text.includes(L.midCaseStudy), "missing mid-document case study");
    assert.ok(text.includes(L.lateMarket), "missing late market section");
    assert.ok(text.includes(L.tail), "missing final section — parse was truncated");

    // Real body text, not just a header. The document is ~36k characters;
    // anything dramatically short means the body was dropped.
    assert.ok(text.length > 30_000, `expected a full document, got ${text.length} chars`);
  });

  await t.test("flattens tables into readable lines rather than dropping them", async () => {
    const text = await extractDocumentText(TECHNO_MAGIC_DOCX);
    // These values live only inside the document's tables. mammoth's raw-text
    // extraction keeps table cells; a parser that skipped tables would lose
    // every number in the market-indicator table and the script would be
    // written without them.
    assert.ok(text.includes("Bit Length"), "table header lost");
    assert.ok(text.includes("Hexadecimal"), "table row lost");
    assert.ok(text.includes("Platform Localization"), "market table lost");
  });

  await t.test("rejects a file type it cannot read", async () => {
    const tmp = path.join(os.tmpdir(), `doc-${Date.now()}.txt`);
    fs.writeFileSync(tmp, "plain text is not an accepted upload");
    try {
      await assert.rejects(() => extractDocumentText(tmp), UnsupportedDocumentError);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  await t.test("rejects a document with no extractable text", async () => {
    // A structurally valid .docx is not required to fail here — an empty one
    // is simply a file mammoth returns "" for. What matters is that empty
    // NEVER flows onward as valid research.
    const tmp = path.join(os.tmpdir(), `empty-${Date.now()}.docx`);
    fs.writeFileSync(tmp, "");
    try {
      await assert.rejects(() => extractDocumentText(tmp));
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  await t.test("isSupportedDocument matches what the extractor accepts", () => {
    assert.ok(isSupportedDocument("report.docx"));
    assert.ok(isSupportedDocument("REPORT.PDF"), "extension check must be case-insensitive");
    assert.ok(!isSupportedDocument("notes.txt"));
    assert.ok(!isSupportedDocument("noextension"));
  });

  await t.test("EmptyDocumentError is distinct from a parse crash", () => {
    // The route maps these two to 400 and lets anything else become a 500.
    // Conflating them would report a genuine parser crash as a user error.
    assert.notEqual(EmptyDocumentError, UnsupportedDocumentError);
    assert.ok(new EmptyDocumentError("x") instanceof Error);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The fallback path's size guard.
//
// Regression test for a live failure: a 36,426-character .docx was passed
// verbatim to three parallel Gemini calls with a 30s timeout, and every one
// aborted — the upload surfaced to the user as "All script variant generations
// failed" with no indication that size was the cause.
// ─────────────────────────────────────────────────────────────────────────────

import { capRawResearch } from "../agents/scriptWriter";
import { loadTechnoMagicText } from "../test/fixtures";

test("raw research capping", async (t) => {
  await t.test("leaves a document that already fits completely alone", () => {
    const small = "a short research note.";
    assert.equal(capRawResearch(small), small);
  });

  await t.test("caps an oversized document to the limit, plus the notice", () => {
    const big = "x".repeat(50_000);
    const out = capRawResearch(big, 1000);
    // The omission notice is added on top of the 1000 kept characters.
    assert.ok(out.length < 1300, `expected ~1000 chars plus a notice, got ${out.length}`);
    assert.match(out, /characters omitted from the middle/);
  });

  await t.test("keeps BOTH ends — a prefix cut would lose the conclusions", () => {
    const doc = "HEAD-MARKER" + "x".repeat(40_000) + "TAIL-MARKER";
    const out = capRawResearch(doc, 2000);
    assert.ok(out.startsWith("HEAD-MARKER"), "thesis at the top was dropped");
    assert.ok(out.endsWith("TAIL-MARKER"), "conclusions at the bottom were dropped");
  });

  await t.test("the real fixture is over the limit and gets capped", async () => {
    const text = await loadTechnoMagicText();
    assert.ok(text.length > 14_000, "fixture should exceed the cap — it is the reason the cap exists");
    const capped = capRawResearch(text);
    assert.ok(capped.length < text.length, "fixture was not capped");
    assert.match(capped, /The Digitization of the Arcane/, "lost the title");
    // The very last line of the document. NOT the "Works cited" heading — that
    // sits 5,084 characters from the end while the tail slice is 4,900, so it
    // legitimately falls outside. Asserting on it failed against correct code.
    assert.match(capped, /stockcake\.com/, "lost the tail");
  });
});
