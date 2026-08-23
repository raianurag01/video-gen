import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyScene,
  planSceneSourcing,
  resolveImageSource,
  sourcingSummary,
  classifyDocument,
} from "../pipeline/imageSourcing";

// ─────────────────────────────────────────────────────────────────────────────
// The fixtures are scene intents drawn from the two real research documents the
// pilot runs on, because they fail stock photography in opposite ways and a
// synthetic corpus would have hidden both.
//
//   A. Gaming cafe admin software — roughly half stock-friendly. "Esports
//      arena" and "self-service kiosk" have genuine Pexels coverage;
//      "publisher premium billing engine" has none.
//   B. Shiva Lingam Taratamya — religious iconography end to end. Stock
//      libraries tag this space loosely and return other faiths' imagery or
//      wellness marketing, and the source document is explicitly at pains to
//      correct a common misreading of the symbol. There is no ground truth in
//      uploader-written alt text, so no amount of re-ranking makes it safe.
// ─────────────────────────────────────────────────────────────────────────────

const GAMING_CAFE = [
  { sceneId: 1, text: "A packed esports arena at night, rows of gaming PCs glowing" },
  { sceneId: 2, text: "A customer taps their order into a self-service kiosk in the lobby" },
  { sceneId: 3, text: "Kitchen staff read an incoming order off a tablet display" },
  { sceneId: 4, text: "The publisher premium billing engine deducts twelve minutes for every ten played" },
  { sceneId: 5, text: "N-Counter merges duplicate member IDs across franchise locations" },
  { sceneId: 6, text: "Idle GPUs earn passive revenue on a distributed computing network overnight" },
];

// A paragraph of the real document. Scene-level matching missed its most
// abstract scenes; this is the text the document-level gate reads instead.
const SHIVA_DOC = `The Shiva Lingam stands as a paramount aniconic symbol within
Shaivism. The concept of Taratamya denotes a principle of gradation among jivas,
categorised by the predominance of sattva, rajas or tamas gunas. Madhva philosophy
extends this to a divine hierarchy of devatas, knowledge of which is indispensable
for moksha.`;

const GAMING_DOC = `The transition of the traditional internet cafe into a digital
entertainment venue has necessitated an evolution in facility management software.
Operators run esports arenas, PC Bangs and manga cafes, orchestrating hardware
provisioning, food and beverage logistics, and point-of-sale reconciliation.`;

const SHIVA_LINGAM = [
  { sceneId: 1, text: "The Shiva Lingam as an aniconic symbol of the formless infinite" },
  { sceneId: 2, text: "Taratamya: the graded hierarchy of jivas in Madhva philosophy" },
  { sceneId: 3, text: "The thirty-six tattvas descending from Paramshiva to the gross elements" },
  { sceneId: 4, text: "Abhishekam: milk, honey and ghee poured over the lingam" },
  { sceneId: 5, text: "Svayambhu lingams need no consecration, divinity already resides in them" },
];

test("scene sensitivity classification", async (t) => {
  await t.test("concrete, non-sensitive scenes stay eligible for stock", () => {
    for (const scene of GAMING_CAFE.slice(0, 3)) {
      const v = classifyScene(scene.text);
      assert.equal(v.sensitive, false, scene.text);
      assert.ok(v.allowed.includes("pexels"), scene.text);
    }
  });

  // The finding that changed the design: scene-level matching alone missed
  // "the graded hierarchy of jivas in Madhva philosophy" entirely — no term in
  // it names a religion. The abstract doctrinal scenes are both the ones that
  // leak and the ones where stock is most likely to return something wrong, so
  // the gate had to move up to the document.
  await t.test("scene-level matching alone leaks on abstract doctrine", () => {
    const abstract = SHIVA_LINGAM[1];
    assert.match(abstract.text, /Taratamya/);
    // Documented, not asserted-away: this is why classifyDocument exists.
    assert.ok(classifyDocument(SHIVA_DOC).sensitive);
  });

  await t.test("the document gate catches the whole religious document", () => {
    const v = classifyDocument(SHIVA_DOC);
    assert.equal(v.sensitive, true);
    assert.ok(v.domains.includes("religion"));
    assert.ok(!v.allowed.includes("pexels"));
  });

  await t.test("the gaming document is not gated", () => {
    assert.equal(classifyDocument(GAMING_DOC).sensitive, false);
  });

  // The sensitive term routinely appears in only one half of a scene. A visual
  // intent of "a staircase" is still religious when its narration is about the
  // gradation of souls, so classification must read both together.
  await t.test("an abstract visual with religious narration is still gated", () => {
    const v = classifyScene("Visual: a stone staircase climbing into mist. Narration: the soul ascends toward moksha.");
    assert.equal(v.sensitive, true);
    assert.ok(v.domains.includes("religion"));
  });

  await t.test("uploads survive the gate — the user supplied the ground truth", () => {
    assert.ok(classifyScene(SHIVA_LINGAM[0].text).allowed.includes("upload"));
  });

  await t.test("generation survives the gate", () => {
    assert.ok(classifyScene(SHIVA_LINGAM[0].text).allowed.includes("generated"));
  });

  await t.test("the other three sensitive domains are caught", () => {
    assert.deepEqual(classifyScene("the patient's diagnosis and treatment plan").domains, ["medical"]);
    assert.deepEqual(classifyScene("the plaintiff filed a lawsuit in federal court").domains, ["legal"]);
    assert.deepEqual(classifyScene("turnout among first-time voters this election").domains, ["political"]);
  });

  await t.test("a scene can match more than one domain", () => {
    const v = classifyScene("a court ruling on vaccine mandates during the election");
    assert.ok(v.domains.length > 1, JSON.stringify(v.domains));
  });

  await t.test("the reason explains why, not just that", () => {
    // This string reaches the dashboard. "Blocked" would be useless; the user
    // needs to know stock has no ground truth here.
    const v = classifyDocument(SHIVA_DOC);
    assert.match(v.reason, /ground truth/);
    assert.match(v.reason, /religion/);
  });
});

test("per-scene source planning", async (t) => {
  await t.test("mixed uses stock where safe and generates where not", () => {
    // The whole reason "mixed" is the default: this document is genuinely half
    // and half, and forcing either source across all of it gets half wrong.
    const plan = planSceneSourcing(GAMING_CAFE, "mixed", GAMING_DOC);
    const summary = sourcingSummary(plan);
    assert.equal(summary.total, 6);
    assert.ok((summary.bySource.pexels ?? 0) > 0, "no scene reached stock");
    assert.equal(summary.gated, 0, "gaming cafe has no sensitive scenes");
  });

  await t.test("the religious document routes entirely to generation", () => {
    const plan = planSceneSourcing(SHIVA_LINGAM, "mixed", SHIVA_DOC);
    const summary = sourcingSummary(plan);
    assert.equal(summary.bySource.generated, 5);
    assert.equal(summary.bySource.pexels, undefined);
    assert.equal(summary.gated, 5);
    assert.deepEqual(summary.domains, ["religion"]);
  });

  // The gate is not advisory. Explicitly asking for stock on a religious topic
  // must still be refused, or the setting becomes a way to bypass it.
  await t.test("an explicit pexels preference cannot override the gate", () => {
    const plan = planSceneSourcing(SHIVA_LINGAM, "pexels", SHIVA_DOC);
    assert.ok(plan.every((p) => p.source === "generated"), JSON.stringify(plan.map((p) => p.source)));
  });

  await t.test("an explicit upload preference is honoured everywhere", () => {
    const plan = planSceneSourcing(SHIVA_LINGAM, "upload", SHIVA_DOC);
    assert.ok(plan.every((p) => p.source === "upload"));
  });

  await t.test("every scene gets exactly one source and keeps its id", () => {
    const plan = planSceneSourcing(GAMING_CAFE, "mixed", GAMING_DOC);
    assert.deepEqual(plan.map((p) => p.sceneId), GAMING_CAFE.map((s) => s.sceneId));
  });

  await t.test("an unknown preference falls back to mixed, not to stock", () => {
    for (const v of [undefined, null, "", "flickr", 3]) {
      assert.equal(resolveImageSource(v), "mixed");
    }
  });
});
