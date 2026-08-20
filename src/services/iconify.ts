import fs from "fs";
import path from "path";

const SEARCH = "https://api.iconify.design/search";
const CACHE_DIR = path.resolve(__dirname, "../../assets/icon-cache");

// Prefer clean outline/line icon sets (hand-drawn-ish reads best on a whiteboard).
const PREFERRED = ["tabler", "lucide", "mdi", "ph", "iconoir", "carbon", "solar", "material-symbols"];

function sanitize(k: string): string {
  return k.replace(/[^a-z0-9]+/gi, "_").toLowerCase() || "icon";
}

// Resolves a keyword to an outline SVG (dark ink, ~220px) from the Iconify
// library, cached to disk and embedded into the whiteboard plan so the render
// stage stays offline/deterministic. Returns null on any failure → the stage
// falls back to its small inline icon set.
export async function resolveIcon(keyword: string): Promise<string | null> {
  const safe = sanitize(keyword);
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cacheFile = path.join(CACHE_DIR, `${safe}.svg`);
  if (fs.existsSync(cacheFile)) {
    const cached = fs.readFileSync(cacheFile, "utf8");
    return cached.includes("<svg") ? cached : null;
  }
  try {
    const res = await fetch(`${SEARCH}?query=${encodeURIComponent(keyword)}&limit=32`);
    if (!res.ok) return null;
    const data = (await res.json()) as { icons?: string[] };
    const icons = data.icons ?? [];
    if (icons.length === 0) return null;

    const chosen = icons.find((i) => PREFERRED.includes(i.split(":")[0])) ?? icons[0];
    const [prefix, name] = chosen.split(":");
    if (!prefix || !name) return null;

    const svgRes = await fetch(`https://api.iconify.design/${prefix}/${name}.svg?height=220&color=%2316324f`);
    if (!svgRes.ok) return null;
    const svg = await svgRes.text();
    if (!svg.includes("<svg")) return null;

    fs.writeFileSync(cacheFile, svg, "utf8");
    return svg;
  } catch {
    return null;
  }
}
