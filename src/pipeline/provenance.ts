// Where everything in a finished video came from.
//
// The pipeline already knows all of this — the photographer's name, the Pexels
// id, which pictures were generated rather than found, which voice spoke — and
// then throws it away after printing a progress line. That is fine right up
// until someone asks whether a video is safe to publish, at which point the
// answer is a shrug.
//
// This module records the FACTS and points at the licence. It deliberately does
// NOT adjudicate: it will not tell you a clip is cleared for commercial use,
// because that depends on the plan the account is on and on terms that change.
// A manifest saying "this photograph is Pexels id 7862507 by Alena Darmel,
// licence at pexels.com/license" is useful and true. One saying "cleared for
// commercial use" would be neither.

export type AssetOrigin =
  | {
      kind: "stock";
      provider: "pexels";
      id: number;
      photographer: string;
      sourceUrl: string;
      description: string;
    }
  | { kind: "generated"; provider: string; model: string; prompt: string }
  | { kind: "upload"; originalName?: string }
  | { kind: "narration"; provider: string; voiceId: string; voiceKind?: string }
  | { kind: "music"; provider: string; brief: string };

export interface AssetRecord {
  /** Where it appears — "shot 3", "narration", "score". */
  role: string;
  /** File name only. A full path leaks the machine's directory layout. */
  file: string;
  origin: AssetOrigin;
}

export interface Manifest {
  draftId: string;
  topic: string;
  generatedAt: string;
  assets: AssetRecord[];
  /** One line per distinct licence in play, so the list is short and readable. */
  licences: Array<{ source: string; url: string; note: string }>;
  /** What the operator still has to check themselves. */
  verifyYourself: string[];
  /**
   * The voice and music plan the files were made under, and the date its terms
   * were last read. From ELEVENLABS_PLAN_TIER / ELEVENLABS_TERMS_CHECKED_ON;
   * null when unrecorded, because commercial rights turn on the plan.
   */
  providerTerms: {
    voice: ProviderTerms;
    music: ProviderTerms;
  };
}

export interface ProviderTerms {
  provider: string;
  planTier: string | null;
  termsCheckedOn: string | null;
}

function elevenLabsTerms(): ProviderTerms {
  return {
    provider: "elevenlabs",
    planTier: process.env.ELEVENLABS_PLAN_TIER?.trim() || null,
    termsCheckedOn: process.env.ELEVENLABS_TERMS_CHECKED_ON?.trim() || null,
  };
}

/**
 * Where each provider's terms live, and what the manifest will not claim.
 *
 * These are pointers, not permissions. Two of them turn on which plan the
 * account is on, which this code cannot see and must not guess.
 */
const LICENCE_SOURCES: Record<string, { source: string; url: string; note: string }> = {
  pexels: {
    source: "Pexels",
    url: "https://www.pexels.com/license/",
    note: "Free to use and modify, no attribution required. Do not sell unaltered copies, and do not imply that a depicted person or brand endorses anything.",
  },
  gemini: {
    source: "Google Gemini (generated imagery)",
    url: "https://ai.google.dev/gemini-api/terms",
    note: "Generated output. Note that purely AI-generated work generally cannot be copyrighted, so you may use it but cannot stop others using the same output.",
  },
  elevenlabs: {
    source: "ElevenLabs (synthesised voice and music)",
    url: "https://elevenlabs.io/terms",
    note: "Commercial rights depend on the subscription tier. Confirm the account's plan before publishing anything monetised.",
  },
  upload: {
    source: "Supplied by you",
    url: "",
    note: "Your own material. This tool has no way to verify what rights you hold in it.",
  },
};

function providerKeyOf(origin: AssetOrigin): string {
  switch (origin.kind) {
    case "stock": return origin.provider;
    case "generated": return origin.provider;
    case "upload": return "upload";
    case "narration": return origin.provider;
    case "music": return origin.provider;
  }
}

export function buildManifest(
  draftId: string,
  topic: string,
  assets: AssetRecord[],
  now: Date = new Date()
): Manifest {
  const keys = [...new Set(assets.map((a) => providerKeyOf(a.origin)))];
  const licences = keys
    .map((k) => LICENCE_SOURCES[k])
    .filter((l): l is { source: string; url: string; note: string } => Boolean(l));

  const verify: string[] = [];
  if (keys.includes("elevenlabs")) {
    verify.push(
      "ElevenLabs commercial rights vary by plan. Check your tier covers commercial use of synthesised speech, and of generated music, before publishing anything monetised."
    );
  }
  if (keys.includes("gemini")) {
    verify.push(
      "Generated imagery can unintentionally include a recognisable logo, face or landmark. Look at each generated picture before publishing."
    );
  }
  if (keys.includes("stock")) {
    verify.push(
      "Stock photographs of identifiable people must not be used in a way that implies they endorse a product or hold an opinion."
    );
  }
  // The risk that is not about copyright at all, and the one most likely to
  // actually cost something.
  verify.push(
    "YouTube and Meta both restrict mass-produced or inauthentic content. A correctly licensed video can still be demonetised under those policies if a channel posts many near-identical ones."
  );

  return {
    draftId,
    topic,
    generatedAt: now.toISOString(),
    assets,
    licences,
    verifyYourself: verify,
    providerTerms: { voice: elevenLabsTerms(), music: elevenLabsTerms() },
  };
}

/** One line of credit for an asset, or null when it needs none. */
export function creditLine(a: AssetRecord): string | null {
  const o = a.origin;
  if (o.kind === "stock") {
    return `${a.role}: photograph by ${o.photographer || "unknown"} on Pexels — ${o.sourceUrl}`;
  }
  if (o.kind === "generated") return `${a.role}: image generated with ${o.model}`;
  if (o.kind === "narration") return `${a.role}: synthesised voice (${o.provider}, voice ${o.voiceId})`;
  if (o.kind === "music") return `${a.role}: music generated with ${o.provider}`;
  return null;
}

/**
 * The manifest as text a person can paste into a video description.
 *
 * Pexels does not require attribution, and this does not pretend otherwise —
 * but crediting a photographer is decent, costs nothing, and is the single
 * easiest thing to point at if a platform ever queries a clip.
 */
export function renderCredits(m: Manifest): string {
  const lines: string[] = [
    m.topic || "Untitled",
    `Generated ${m.generatedAt.slice(0, 10)}`,
    "",
    "CREDITS",
  ];

  const credits = m.assets.map(creditLine).filter((l): l is string => Boolean(l));
  lines.push(...(credits.length ? credits : ["  (no attributable assets)"]));

  lines.push("", "LICENCES");
  for (const l of m.licences) {
    lines.push(`  ${l.source}${l.url ? ` — ${l.url}` : ""}`);
    lines.push(`    ${l.note}`);
  }

  lines.push("", "CHECK YOURSELF");
  for (const v of m.verifyYourself) lines.push(`  - ${v}`);

  lines.push(
    "",
    "This file records where each asset came from. It is not legal advice and",
    "does not certify that the video is cleared for any particular use."
  );
  return lines.join("\n");
}
