import type { MemoryAgent, MemorySpecificity } from "./agentMemory";

// Turning what a build noticed into something a future prompt can use.
//
// The bar here is deliberately high, because the failure mode of a learning
// loop is not that it learns nothing — it is that it fills the table with
// hundreds of true, useless sentences and drowns the few that matter. Every
// agent injects the top-ranked lessons into its prompt, so noise here costs
// tokens and attention on every single generation forever.
//
// Three rules decide what survives:
//
//   1. A lesson must be about something a MODEL got wrong. Deterministic
//      behaviour is not a lesson. The sensitivity gate routing a religious
//      topic away from stock is code doing its job; recording it would be
//      writing down our own configuration and calling it learning.
//
//   2. A lesson must be actionable by a PROMPT. "Scene 3 needed grading" tells
//      a future generation nothing it can act on. "Do not put host names in
//      visual.asset" changes the next script.
//
//   3. A pattern, not an incident. One odd keyword is noise; three in one build
//      is a habit worth correcting. Thresholds below are set accordingly.

export type ObservationKind =
  /** The stock ranker rejected every candidate for a keyword the model chose. */
  | "stock_rejected"
  /** A visual.asset label that could not be turned into anything searchable. */
  | "unsearchable_asset_label"
  /** A generated image came back too small to survive a camera move. */
  | "undersized_generation"
  /** Image generation returned nothing at all. */
  | "generation_failed"
  /**
   * The critic LOOKED at a shot and the picture was not what the scene asked
   * for. Distinct from stock_rejected, which is a search coming up empty: this
   * is a picture that was accepted, rendered, and is wrong.
   */
  | "critic_wrong_subject";

export interface BuildObservation {
  kind: ObservationKind;
  /** The offending value — a keyword, an asset label. */
  subject: string;
  detail?: string;
}

export interface LessonDraft {
  rule: string;
  feedbackText: string;
  agent: MemoryAgent;
  confidence: number;
  specificity: MemorySpecificity;
}

/**
 * How many times something must happen in ONE build before it is a lesson.
 *
 * Set above one on purpose. Stock coverage is uneven and a single miss says
 * more about the library than about the model, whereas three misses in seven
 * scenes says the keyword extractor is reaching for terms that photographs do
 * not depict.
 */
export const THRESHOLDS: Record<ObservationKind, number> = {
  stock_rejected: 3,
  // Even one is worth recording: a host name or a word like "overlay" in an
  // asset label is unambiguously a mistake, not bad luck.
  unsearchable_asset_label: 1,
  undersized_generation: 2,
  generation_failed: 2,
  // Three, matching stock_rejected. One wrong picture is a sourcing miss; a
  // third of a film being wrong means the script asked for things no picture
  // could ever have shown.
  critic_wrong_subject: 3,
};

function unique(xs: string[]): string[] {
  return [...new Set(xs.filter((x) => x && x.trim().length > 0))];
}

/** At most a handful of examples, so a rule stays readable in a prompt. */
function sample(xs: string[], n = 3): string {
  const u = unique(xs).slice(0, n);
  return u.map((x) => `"${x}"`).join(", ");
}

/**
 * Distils one build's observations into at most a few general rules.
 *
 * Returns an empty array far more often than not, which is the intended
 * behaviour. A build where everything worked has taught nothing.
 */
export function distillBuildLessons(observations: BuildObservation[]): LessonDraft[] {
  const by = (k: ObservationKind) => observations.filter((o) => o.kind === k);
  const lessons: LessonDraft[] = [];

  const unsearchable = by("unsearchable_asset_label");
  if (unsearchable.length >= THRESHOLDS.unsearchable_asset_label) {
    lessons.push({
      agent: "scriptWriter",
      rule:
        "In visual.asset write what the shot SHOWS, as two or three plain words a photographer " +
        "could shoot — never a host's name, and never production words like overlay, animation, " +
        "graphic, UI or screen. Those describe how a shot is made, not what is in it, and nothing " +
        "can source an image from them.",
      feedbackText:
        `${unsearchable.length} asset label(s) in this build had no photographable subject: ` +
        `${sample(unsearchable.map((o) => o.subject))}.`,
      confidence: 0.85,
      specificity: "general",
    });
  }

  const rejected = by("stock_rejected");
  if (rejected.length >= THRESHOLDS.stock_rejected) {
    lessons.push({
      agent: "styleDirector",
      rule:
        "When choosing a stock search keyword, prefer a concrete object or place over a process or " +
        "a metric. Abstract business and technical concepts have no honest stock photograph, and a " +
        "search for one returns something confidently unrelated.",
      feedbackText:
        `${rejected.length} keyword(s) matched nothing usable in the stock library: ` +
        `${sample(rejected.map((o) => o.subject))}.`,
      confidence: 0.8,
      specificity: "general",
    });
  }

  // Seen, not inferred. This is the only lesson in the system that comes from
  // looking at the finished video, and it is the one that catches what every
  // proxy signal missed — a run where all seven scenes sourced cleanly, every
  // number reported success, and five of the pictures were of the wrong thing.
  const wrong = by("critic_wrong_subject");
  if (wrong.length >= THRESHOLDS.critic_wrong_subject) {
    lessons.push({
      agent: "scriptWriter",
      rule:
        "Describe visuals that a camera could photograph. Motion graphics, animated UI, " +
        "on-screen metrics and diagrammatic overlays cannot be sourced or generated as a still, " +
        "so a scene written around one will always end up illustrated by something else.",
      feedbackText:
        `A review of the finished render found ${wrong.length} shot(s) showing the wrong subject: ` +
        `${sample(wrong.map((o) => o.subject))}.`,
      confidence: 0.9,
      specificity: "general",
    });
  }

  const small = by("undersized_generation");
  if (small.length >= THRESHOLDS.undersized_generation) {
    lessons.push({
      agent: "imageGen",
      rule:
        "Generated images are cropped and slowly zoomed, so they need resolution to spare. Ask for " +
        "the largest available output and keep the subject clear of the frame edges.",
      feedbackText:
        `${small.length} generated image(s) were too small to survive a camera move and had to be ` +
        `held static: ${sample(small.map((o) => o.subject))}.`,
      confidence: 0.75,
      specificity: "narrow",
    });
  }

  const failed = by("generation_failed");
  if (failed.length >= THRESHOLDS.generation_failed) {
    lessons.push({
      agent: "imageGen",
      rule:
        "Keep image prompts concrete and free of proper nouns and brand names — abstract or " +
        "trademark-heavy prompts are the ones that come back empty.",
      feedbackText:
        `${failed.length} image generation(s) returned nothing: ${sample(failed.map((o) => o.subject))}.`,
      confidence: 0.6,
      specificity: "narrow",
    });
  }

  return lessons;
}
