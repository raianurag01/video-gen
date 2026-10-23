import "dotenv/config";
import fs from "fs";
import path from "path";
import { GoogleGenAI } from "@google/genai";
import { getModelName } from "../core/gemini";
import type { PexelsPhoto } from "../services/pexels";

// ─────────────────────────────────────────────────────────────────────────────
// Prompt variant tester.
//
//   npx ts-node src/cli/promptLab.ts <prompt-file>
//
// Runs a candidate judging prompt over the SAME cached Pexels candidates the
// benchmark uses, and reports which photo it would pick per scene. Lets a
// prompt be iterated without editing source, without re-fetching, and without
// touching the production path until it has actually been measured.
//
// The prompt file may use ${sceneContext} and ${keyword}.
// ─────────────────────────────────────────────────────────────────────────────

const DIR = path.resolve(__dirname, "../../bench/ranker");
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

interface Scene { id: string; kind: string; keyword: string; context: string }

// Mirrors rankerBench's SCENES. Kept here rather than imported so a prompt run
// never accidentally mutates the benchmark definition.
const SCENE_FILE = process.env.BENCH_SCENES || path.resolve(__dirname, "../../bench/scenes.json");
const SCENES: Scene[] = JSON.parse(fs.readFileSync(SCENE_FILE, "utf8"));

async function inlineImage(url: string): Promise<{ mimeType: string; data: string } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return { mimeType: res.headers.get("content-type")?.split(";")[0] || "image/jpeg", data: buf.toString("base64") };
  } catch {
    return null;
  }
}

async function judge(image: { mimeType: string; data: string }, prompt: string): Promise<boolean> {
  const r = await ai.models.generateContent({
    model: getModelName(),
    contents: [{ role: "user", parts: [{ inlineData: image }, { text: prompt }] }],
  });
  return /VERDICT:\s*ACCEPT/i.test(r.text ?? "");
}

async function main(): Promise<void> {
  const template = fs.readFileSync(process.argv[2], "utf8");
  const cands = JSON.parse(fs.readFileSync(path.join(DIR, "candidates.json"), "utf8")) as Record<string, PexelsPhoto[]>;
  const labels = JSON.parse(fs.readFileSync(path.join(DIR, "labels.json"), "utf8")) as Record<string, boolean>;

  const rows: Array<Record<string, string>> = [];
  let ok = 0, n = 0;

  for (const s of SCENES) {
    const photos = cands[s.id] ?? [];
    const prompt = template.replace(/\$\{sceneContext\}/g, s.context).replace(/\$\{keyword\}/g, s.keyword);

    const images = await Promise.all(
      photos.map((p) => {
        const url = p.src?.large || p.src?.medium || p.src?.small || p.src?.tiny;
        return url ? inlineImage(url) : Promise.resolve(null);
      })
    );
    const verdicts = await Promise.all(
      images.map((img) => (img ? judge(img, prompt).catch(() => false) : Promise.resolve(false)))
    );

    const accepts = verdicts.filter(Boolean).length;
    const idx = verdicts.findIndex(Boolean);

    let outcome: string;
    if (idx === -1) {
      // Rejecting everything is right when the subject genuinely is not in the
      // library, and wrong when a usable photo was sitting there.
      outcome = s.kind === "absent" ? "ok (rejected all)" : "MISS (over-reject)";
    } else {
      const key = `${s.id}:${photos[idx].id}`;
      outcome = key in labels ? (labels[key] ? "ok" : "MISS") : `UNLABELLED ${photos[idx].id}`;
    }

    if (!outcome.startsWith("UNLABELLED")) {
      n++;
      if (outcome.startsWith("ok")) ok++;
    }
    rows.push({ scene: s.id, kind: s.kind, accepts: `${accepts}/${photos.length}`, outcome });
    console.log(`  ${s.id.padEnd(16)} ${String(accepts + "/" + photos.length).padEnd(7)} ${outcome}`);
  }

  console.log(`\nPrecision@1: ${ok}/${n} = ${((ok / n) * 100).toFixed(0)}%`);
  const byKind: Record<string, { ok: number; n: number }> = {};
  rows.forEach((r) => {
    byKind[r.kind] ??= { ok: 0, n: 0 };
    byKind[r.kind].n++;
    if (r.outcome.startsWith("ok")) byKind[r.kind].ok++;
  });
  for (const [k, v] of Object.entries(byKind)) console.log(`  ${k.padEnd(9)} ${v.ok}/${v.n}`);
}

main().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
