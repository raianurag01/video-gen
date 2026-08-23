// Where a scene's picture comes from.
//
// The photo-story planner does not care which of these produced a file — it
// takes images plus timings. So sourcing is a decision made in FRONT of the
// planner, and this module is where that decision lives.
//
// The non-obvious part is the sensitivity gate. Stock search is ranked by
// uploader-written tags and alt text, which means for religious, medical, legal
// or political subject matter there is no ground truth anywhere in the loop: a
// model re-ranking wrong descriptions cannot detect that they are wrong. In
// those domains a plausible-but-incorrect image is worse than no image, so they
// route away from stock entirely.

export type ImageSource = "upload" | "pexels" | "generated" | "mixed";

const VALID_SOURCES: ImageSource[] = ["upload", "pexels", "generated", "mixed"];

export function resolveImageSource(v: unknown): ImageSource {
  return VALID_SOURCES.includes(v as ImageSource) ? (v as ImageSource) : "mixed";
}

/**
 * Domains where a wrong picture is not merely off-brief.
 *
 * Each entry is deliberately broad. A false positive costs one generated image
 * instead of a free stock one; a false negative ships a factually wrong or
 * disrespectful picture of someone's religion or someone's diagnosis. Those are
 * not symmetric, so this errs heavily toward catching too much.
 */
const SENSITIVE_PATTERNS: Array<{ domain: string; pattern: RegExp }> = [
  {
    domain: "religion",
    // Stock libraries tag religious imagery loosely — searches in this space
    // routinely return a different faith's iconography, or marketing photography
    // that borrows the aesthetic without the substance.
    pattern:
      /\b(shiva|shiv|linga(m|s)?|vishnu|brahma|krishna|ganesh(a)?|devi|durga|kali|hindu|vedic|puran(a|ic)|upanishad|tantra|tattva|yoga(?:-|\s)?sutra|moksha|mantra|puja|abhishek(am)?|temple|shrine|deity|deities|god(dess)?|divine|sacred|scripture|prayer|worship|ritual|buddh(a|ist|ism)|islam(ic)?|muslim|mosque|quran|christ(ian|ianity)?|jesus|church|bible|jew(ish)?|synagogue|torah|sikh|gurdwara|jain|spiritual|soul|liberation|salvation|pilgrimage|monk|priest|saint)\b/i,
  },
  {
    domain: "medical",
    pattern:
      /\b(patient|diagnos(is|tic|e[sd])?|symptom|disease|disorder|syndrome|cancer|tumou?r|therapy|treatment|surgery|surgical|clinical|prescription|medication|dosage|vaccine|infection|mental health|depression|anxiety disorder|psychiatric)\b/i,
  },
  {
    domain: "legal",
    pattern:
      /\b(lawsuit|litigation|plaintiff|defendant|court|judge|jury|verdict|indict(ed|ment)|convicted|criminal|felony|statute|regulation|compliance|ordinance|legislation|attorney|prosecut(or|ion))\b/i,
  },
  {
    domain: "political",
    pattern:
      /\b(election|candidate|campaign|voter|ballot|parliament|congress|senator|minister|president|prime minister|party|protest|activis(m|t)|refugee|immigration|war|conflict|military|sanction)\b/i,
  },
];

export interface SensitivityVerdict {
  sensitive: boolean;
  /** Which domains matched. Empty when not sensitive. */
  domains: string[];
  /** What sourcing this text is allowed to use. */
  allowed: Exclude<ImageSource, "mixed">[];
  /** Human/agent-readable justification, surfaced in logs and the dashboard. */
  reason: string;
}

/**
 * Classifies the WHOLE research document, and is the primary gate.
 *
 * Scene-level matching alone provably leaks. Tested against a real document on
 * Shiva Lingam Taratamya, the scene "the graded hierarchy of jivas in Madhva
 * philosophy" matched no term at all — and the abstract, doctrinal scenes that
 * slip through are precisely the ones where stock photography is most likely to
 * return something wrong. Sensitivity is a property of the SUBJECT, not of each
 * individual sentence, so it is decided once over the full text where the
 * vocabulary is dense and then applied to every scene in that document.
 *
 * A single hit is enough. A document that mentions somebody's religion once is
 * a document where a mis-tagged stock photo can still land in the wrong place.
 */
export function classifyDocument(fullText: string): SensitivityVerdict {
  return classifyScene(fullText);
}

/**
 * Decides what a single scene is allowed to source from.
 *
 * `text` should be everything known about the scene — its narration or on-screen
 * text plus its visual intent — because the sensitive term often appears in only
 * one of them. A scene whose narration says "the graded hierarchy of souls" and
 * whose visual intent says "a staircase" is still a religious scene.
 */
export function classifyScene(text: string): SensitivityVerdict {
  const domains = SENSITIVE_PATTERNS.filter((p) => p.pattern.test(text)).map((p) => p.domain);

  if (domains.length === 0) {
    return {
      sensitive: false,
      domains: [],
      allowed: ["upload", "pexels", "generated"],
      reason: "No sensitive subject matter detected — stock photography is appropriate.",
    };
  }

  return {
    sensitive: true,
    domains,
    // Uploads stay allowed: a human deliberately choosing a picture of their own
    // religion or their own case file is exactly the ground truth stock lacks.
    allowed: ["upload", "generated"],
    reason:
      `Matched ${domains.join(", ")}. Stock libraries rank on uploader-written tags, so there is no ` +
      `ground truth here and a model re-ranking those tags cannot detect that they are wrong. ` +
      `A plausible-but-incorrect image in this domain is worse than none, so stock is excluded.`,
  };
}

export interface SceneSourcing {
  sceneId: number;
  source: Exclude<ImageSource, "mixed">;
  sensitive: boolean;
  domains: string[];
  reason: string;
}

/**
 * Assigns a source to every scene.
 *
 * `preferred` is the draft-level choice. Per scene it is honoured unless the
 * sensitivity gate forbids it, in which case the scene falls back to generation.
 * "mixed" means "use stock where it is safe and generate where it is not", which
 * is the right default for a real research document: both of the pilot topics
 * contain a mixture of stock-friendly and stock-hostile scenes, and forcing one
 * source across the whole video gets one half of it wrong.
 */
export function planSceneSourcing(
  scenes: Array<{ sceneId: number; text: string }>,
  preferred: ImageSource,
  documentText?: string
): SceneSourcing[] {
  // The document verdict dominates. Where it is available it gates every scene,
  // including the abstract ones whose own text names nothing sensitive. Falling
  // back to per-scene matching when it is absent is strictly worse and is only
  // there so a caller without the source text still gets some protection.
  const docVerdict = documentText ? classifyDocument(documentText) : null;

  return scenes.map((scene) => {
    const own = classifyScene(scene.text);
    const verdict: SensitivityVerdict =
      docVerdict && docVerdict.sensitive
        ? {
            ...docVerdict,
            domains: [...new Set([...docVerdict.domains, ...own.domains])],
          }
        : own;

    // An explicit upload choice is the user handing us the picture. Nothing to
    // gate — they already supplied the ground truth.
    if (preferred === "upload") {
      return { sceneId: scene.sceneId, source: "upload", sensitive: verdict.sensitive, domains: verdict.domains, reason: "User-supplied image." };
    }

    const wanted: Exclude<ImageSource, "mixed"> = preferred === "mixed" ? "pexels" : preferred;

    if (verdict.allowed.includes(wanted)) {
      return { sceneId: scene.sceneId, source: wanted, sensitive: verdict.sensitive, domains: verdict.domains, reason: verdict.reason };
    }

    return {
      sceneId: scene.sceneId,
      source: "generated",
      sensitive: verdict.sensitive,
      domains: verdict.domains,
      reason: verdict.reason,
    };
  });
}

/**
 * Share of scenes that ended up generated because of the gate.
 *
 * Worth surfacing rather than burying: a document that routes almost everything
 * away from stock is telling you it is an abstract or sensitive topic, which is
 * a real cost signal (generation is not free) and a real quality signal before
 * anybody watches the render.
 */
export function sourcingSummary(plan: SceneSourcing[]): {
  total: number;
  bySource: Record<string, number>;
  gated: number;
  domains: string[];
} {
  const bySource: Record<string, number> = {};
  const domains = new Set<string>();
  let gated = 0;
  for (const s of plan) {
    bySource[s.source] = (bySource[s.source] ?? 0) + 1;
    if (s.sensitive) {
      gated++;
      s.domains.forEach((d) => domains.add(d));
    }
  }
  return { total: plan.length, bySource, gated, domains: [...domains].sort() };
}
