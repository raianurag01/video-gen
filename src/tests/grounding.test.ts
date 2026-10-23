import test from "node:test";
import assert from "node:assert/strict";
import { isGrounded, publishBlockReason, collectSources, assertPublishable, NotGroundedError } from "../pipeline/grounding";
import { attachSources, type PublishMetadata } from "../agents/publisher";
import { DraftsDB } from "../pipeline/db";

const PACK = { topic: "How transformers work", claims: [] } as any;

const META: PublishMetadata = {
  title: "How transformers work",
  description: "Self-attention, explained.",
  tags: ["ai"],
  firstCommentHook: "What should we cover next?",
};

test("grounding", async (t) => {
  await t.test("a draft built from a verified research pack is grounded", () => {
    assert.equal(isGrounded({ grounded: true, researchPack: PACK }), true);
  });

  await t.test("a draft that fell back to raw text is not grounded", () => {
    assert.equal(isGrounded({ grounded: false, researchPack: null }), false);
  });

  // Drafts saved before the flag existed: the pack is the only evidence.
  await t.test("a legacy draft is grounded only if it has a research pack", () => {
    assert.equal(isGrounded({ researchPack: PACK }), true);
    assert.equal(isGrounded({ researchPack: null }), false);
    assert.equal(isGrounded({}), false);
  });

  await t.test("the explicit flag wins over the pack", () => {
    assert.equal(isGrounded({ grounded: false, researchPack: PACK }), false);
  });

  await t.test("publishing an ungrounded draft is blocked with a reason", () => {
    const reason = publishBlockReason({ grounded: false, researchPack: null });
    assert.ok(reason && reason.length > 0);
    assert.equal(publishBlockReason({ grounded: true, researchPack: PACK }), null);
  });

  await t.test("sources are web citations, deduplicated, http(s) only", () => {
    const sources = collectSources({
      asOf: "2026-09-17T00:00:00Z",
      summary: "",
      citations: ["https://a.example/x", "https://a.example/x", "javascript:alert(1)", "  http://b.example  ", ""],
    });
    assert.deepEqual(sources, ["https://a.example/x", "http://b.example"]);
    assert.deepEqual(collectSources(null), []);
  });

  await t.test("youtube metadata lists sources in the description", () => {
    const meta = attachSources(META, ["https://a.example/x", "https://b.example/y"], "youtube");
    assert.deepEqual(meta.sources, ["https://a.example/x", "https://b.example/y"]);
    assert.match(meta.description, /Sources:\n- https:\/\/a\.example\/x\n- https:\/\/b\.example\/y$/);
    assert.equal(META.description, "Self-attention, explained.", "input is not mutated");
  });

  await t.test("short-form metadata carries sources but keeps its description", () => {
    const meta = attachSources(META, ["https://a.example/x"], "x");
    assert.deepEqual(meta.sources, ["https://a.example/x"]);
    assert.equal(meta.description, META.description);
  });

  await t.test("no sources leaves the description alone", () => {
    const meta = attachSources(META, [], "youtube");
    assert.deepEqual(meta.sources, []);
    assert.equal(meta.description, META.description);
  });

  await t.test("grounded and sources survive a save and an update", () => {
    const dbx = new DraftsDB();
    const id = `grounding-${Date.now()}`;
    dbx.saveDraft({
      id,
      createdAt: new Date().toISOString(),
      topic: "t",
      variants: {},
      activeVariantId: null,
      researchPack: null,
      grounded: false,
      sources: ["https://a.example/x"],
    });
    const saved = dbx.getDraft(id)!;
    assert.equal(saved.grounded, false);
    assert.deepEqual(saved.sources, ["https://a.example/x"]);

    dbx.updateDraft(id, { grounded: true, researchPack: PACK, sources: [] });
    const updated = dbx.getDraft(id)!;
    assert.equal(updated.grounded, true);
    assert.deepEqual(updated.sources, []);
  });
});

test("assertPublishable refuses an ungrounded draft with a 409", () => {
  assert.doesNotThrow(() => assertPublishable({ grounded: true }));
  assert.throws(() => assertPublishable({ grounded: false }), (err: NotGroundedError) =>
    err instanceof NotGroundedError && err.statusCode === 409 && /not grounded/.test(err.message));
  assert.throws(() => assertPublishable({}), NotGroundedError, "a legacy draft with no research pack is ungrounded");
});
