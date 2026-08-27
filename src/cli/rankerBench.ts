import "dotenv/config";
import fs from "fs";
import path from "path";
import {
  rankByImage,
  rankByAltText,
  NO_ACCEPTABLE_PHOTO,
  RANKER_UNAVAILABLE,
  type PexelsPhoto,
} from "../services/pexels";

// ─────────────────────────────────────────────────────────────────────────────
// Stock-photo ranker benchmark.
//
//   npx ts-node src/cli/rankerBench.ts fetch    # pull candidates once, cache
//   npx ts-node src/cli/rankerBench.ts run      # run both rankers, emit picks
//   npx ts-node src/cli/rankerBench.ts score    # apply labels, print P@1 + CI
//
// The metric is Precision@1: was the photo the system ACTUALLY CHOSE correct?
// That is the only number production cares about — the renderer inserts the top
// pick and nothing downstream reconsiders it.
//
// Only the CHOSEN photo needs a human label, not all fifteen candidates. That
// turns labelling from 15N images into at most 2N, and the two rankers often
// land on the same photo, so in practice it is fewer still.
//
// Candidates are fetched ONCE and cached to disk, so both rankers are measured
// against byte-identical inputs and a re-run costs no Pexels quota.
// ─────────────────────────────────────────────────────────────────────────────

const DIR = path.resolve(__dirname, "../../bench/ranker");
const CANDIDATES = path.join(DIR, "candidates.json");
const PICKS = path.join(DIR, "picks.json");
const LABELS = path.join(DIR, "labels.json");
const THUMBS = path.join(DIR, "thumbs");

/**
 * Scenes deliberately spanning the three cases that behave differently:
 *
 *   concrete  — the subject is a thing you can photograph. Both rankers should
 *               do well; a gap here would be surprising.
 *   abstract  — the scene states a CLAIM (money, trends, causes). No photograph
 *               shows a claim, so the right answer is a picture of the venue or
 *               subject. This is where alt text does its worst work, because a
 *               caption can contain the claim's vocabulary while the picture
 *               shows something unrelated.
 *   absent    — the subject genuinely is not in a stock library. The correct
 *               behaviour is to reject everything, and a ranker that cannot
 *               reject will confidently return something wrong.
 */
interface Scene {
  id: string;
  kind: "concrete" | "abstract" | "absent";
  keyword: string;
  context: string;
}

const SCENE_FILE = process.env.BENCH_SCENES || path.resolve(__dirname, "../../bench/scenes.json");
const SCENES: Scene[] = JSON.parse(fs.readFileSync(SCENE_FILE, "utf8"));

type Candidates = Record<string, PexelsPhoto[]>;
type Picks = Record<string, { alt: number; image: number }>;
/** photoKey ("sceneId:photoId") -> was this the right picture for that scene? */
type Labels = Record<string, boolean>;

function load<T>(f: string, fallback: T): T {
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as T) : fallback;
}
function save(f: string, v: unknown): void {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v, null, 2));
}

async function fetchCandidates(): Promise<void> {
  const key = process.env.PEXELS_API_KEY;
  if (!key) throw new Error("PEXELS_API_KEY not set");
  const out: Candidates = load(CANDIDATES, {});

  for (const s of SCENES) {
    if (out[s.id]?.length) {
      console.log(`  ${s.id}: cached (${out[s.id].length})`);
      continue;
    }
    const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(s.keyword)}&per_page=15&orientation=portrait`;
    const res = await fetch(url, { headers: { Authorization: key } });
    const data = (await res.json()) as { photos?: PexelsPhoto[] };
    out[s.id] = data.photos ?? [];
    console.log(`  ${s.id}: fetched ${out[s.id].length}`);
  }
  save(CANDIDATES, out);
  console.log(`\ncandidates -> ${CANDIDATES}`);
}

async function runRankers(): Promise<void> {
  const cands = load<Candidates>(CANDIDATES, {});
  if (!Object.keys(cands).length) throw new Error("run `fetch` first");
  const picks: Picks = {};
  fs.mkdirSync(THUMBS, { recursive: true });

  for (const s of SCENES) {
    const photos = cands[s.id] ?? [];
    if (photos.length === 0) continue;

    // Same candidates, same order, both rankers. Sequential so the two are not
    // competing for rate limit and skewing each other's failure rate.
    const alt = await rankByAltText(photos, s.keyword, s.context);
    const image = await rankByImage(photos, s.keyword, s.context);
    picks[s.id] = { alt, image };

    for (const idx of [alt, image]) {
      if (idx < 0) continue;
      const p = photos[idx];
      const dest = path.join(THUMBS, `${s.id}__${p.id}.jpg`);
      if (fs.existsSync(dest)) continue;
      const url = p.src?.medium || p.src?.small || p.src?.tiny;
      if (!url) continue;
      const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
      fs.writeFileSync(dest, buf);
    }

    const name = (i: number) => (i === NO_ACCEPTABLE_PHOTO ? "REJECT-ALL" : i === RANKER_UNAVAILABLE ? "UNAVAILABLE" : `#${i} (${photos[i].id})`);
    console.log(`  ${s.id.padEnd(16)} alt=${name(alt).padEnd(18)} image=${name(image)}`);
  }
  save(PICKS, picks);
  console.log(`\npicks -> ${PICKS}\nthumbs -> ${THUMBS}\nLabel each thumb in labels.json as "sceneId:photoId": true|false`);
}

/** Wilson score interval — sane on small n, unlike the normal approximation. */
function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 0];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

function score(): void {
  const cands = load<Candidates>(CANDIDATES, {});
  const picks = load<Picks>(PICKS, {});
  const labels = load<Labels>(LABELS, {});
  if (!Object.keys(labels).length) throw new Error(`no labels yet — fill ${LABELS}`);

  const rows: Array<{ scene: string; kind: string; alt: string; image: string }> = [];
  const tally = { alt: { ok: 0, n: 0 }, image: { ok: 0, n: 0 } };
  const byKind: Record<string, { alt: number; image: number; n: number }> = {};

  for (const s of SCENES) {
    const pk = picks[s.id];
    if (!pk) continue;
    const photos = cands[s.id] ?? [];
    byKind[s.kind] ??= { alt: 0, image: 0, n: 0 };
    byKind[s.kind].n++;

    const verdict = (idx: number): string => {
      // Rejecting everything is CORRECT when the subject is genuinely absent
      // from stock, and wrong when a usable photo was there to be found.
      if (idx === NO_ACCEPTABLE_PHOTO) return s.kind === "absent" ? "ok(reject)" : "MISS(over-reject)";
      if (idx === RANKER_UNAVAILABLE) return "unavailable";
      const key = `${s.id}:${photos[idx]?.id}`;
      if (!(key in labels)) return "unlabelled";
      return labels[key] ? "ok" : "MISS";
    };

    const a = verdict(pk.alt), i = verdict(pk.image);
    rows.push({ scene: s.id, kind: s.kind, alt: a, image: i });

    for (const [name, v] of [["alt", a], ["image", i]] as const) {
      if (v === "unlabelled" || v === "unavailable") continue;
      tally[name].n++;
      if (v.startsWith("ok")) {
        tally[name].ok++;
        byKind[s.kind][name]++;
      }
    }
  }

  console.table(rows);
  console.log("\nPrecision@1 — did the photo the system CHOSE turn out to be right?\n");
  for (const k of ["alt", "image"] as const) {
    const { ok, n } = tally[k];
    const [lo, hi] = wilson(ok, n);
    const label = k === "alt" ? "alt-text (before)" : "visual  (after) ";
    console.log(`  ${label}  ${ok}/${n} = ${((ok / n) * 100).toFixed(0)}%   95% CI [${(lo * 100).toFixed(0)}%, ${(hi * 100).toFixed(0)}%]`);
  }

  console.log("\nBy scene kind:");
  for (const [kind, v] of Object.entries(byKind)) {
    console.log(`  ${kind.padEnd(9)} n=${v.n}   alt ${v.alt}/${v.n}   image ${v.image}/${v.n}`);
  }

  // McNemar's exact test on the discordant pairs — the correct test for two
  // systems judged on the SAME items, which is what this is.
  let altOnly = 0, imgOnly = 0;
  for (const r of rows) {
    const a = r.alt.startsWith("ok"), i = r.image.startsWith("ok");
    if (a && !i) altOnly++;
    if (i && !a) imgOnly++;
  }
  const nd = altOnly + imgOnly;
  console.log(`\nDisagreements: visual right where alt-text wrong = ${imgOnly}, reverse = ${altOnly}`);
  if (nd > 0) {
    // Two-sided exact binomial p under H0: a disagreement is a coin flip.
    const c = (n: number, k: number): number => { let r = 1; for (let j = 0; j < k; j++) r = (r * (n - j)) / (j + 1); return r; };
    let p = 0;
    const worse = Math.min(altOnly, imgOnly);
    for (let j = 0; j <= worse; j++) p += c(nd, j) * Math.pow(0.5, nd);
    console.log(`McNemar exact (two-sided): p = ${Math.min(1, 2 * p).toFixed(4)}${2 * p < 0.05 ? "  — significant at 0.05" : "  — NOT significant"}`);
  }
}

const cmd = process.argv[2];
const run =
  cmd === "fetch" ? fetchCandidates
  : cmd === "run" ? runRankers
  : cmd === "score" ? async () => score()
  : null;

if (!run) {
  console.error("usage: rankerBench.ts fetch|run|score");
  process.exit(1);
}
run().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
