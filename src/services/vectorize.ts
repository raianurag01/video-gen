import fs from "fs";

// potrace ships no type declarations — type the bit we use inline.
interface PotraceInstance {
  loadImage(path: string, cb: (err: Error | null) => void): void;
  getSVG(): string;
}
const potrace = require("potrace") as {
  Potrace: new (opts?: Record<string, unknown>) => PotraceInstance;
};

// Traces a black-line raster illustration (the imageGen PNG) into an SVG using
// potrace, so the whiteboard stage can animate the strokes being drawn
// (stroke-dashoffset) with a hand following the pen tip — a real
// "drawn-by-hand" effect instead of a flat image reveal. Cached beside the PNG
// (same path, `.svg`). Returns the SVG file path, or null on failure so the
// caller falls back to the raster wipe.
export async function vectorizeIllustration(pngPath: string): Promise<string | null> {
  if (!fs.existsSync(pngPath)) return null;
  const svgPath = pngPath.replace(/\.png$/i, ".svg");
  if (fs.existsSync(svgPath) && fs.statSync(svgPath).size > 0) return svgPath;

  return new Promise((resolve) => {
    // turdSize drops tiny speckles; optTolerance smooths the curves so the
    // traced path is clean enough to stroke like a marker line.
    const tracer = new potrace.Potrace({
      turdSize: 80,
      optTolerance: 0.4,
      threshold: 160,
      turnPolicy: "minority",
    });
    tracer.loadImage(pngPath, (err: Error | null) => {
      if (err) { resolve(null); return; }
      try {
        const svg = tracer.getSVG();
        if (!svg || !svg.includes("<path")) { resolve(null); return; }
        const cleaned = stripBorderFrame(svg);
        fs.writeFileSync(svgPath, cleaned, "utf8");
        resolve(svgPath);
      } catch {
        resolve(null);
      }
    });
  });
}

// potrace sometimes traces the image's own canvas edge as a shape (a faint
// frame the model drew, or an edge artifact) — a rectangle hugging all four
// borders that has nothing to do with the actual illustration. This detects
// and drops any traced subpath whose bounding box spans nearly the whole
// canvas in both dimensions, and splits the rest into one <path> per shape
// (instead of one combined multi-subpath path) so the stage draws each
// object in the illustration as its own stroke — a more natural sequence
// than tracing everything as one giant continuous line.
function stripBorderFrame(svg: string): string {
  const dims = /width="([\d.]+)"[^>]*height="([\d.]+)"/.exec(svg);
  const width = dims ? parseFloat(dims[1]) : 0;
  const height = dims ? parseFloat(dims[2]) : 0;
  const dMatch = /<path[^>]*\sd="([^"]+)"/.exec(svg);
  if (!width || !height || !dMatch) return svg;

  const fullD = dMatch[1];
  // Each subpath starts with an "M" (moveto) — split keeping the delimiter.
  const subpaths = fullD.split(/(?=M\s)/g).map((s) => s.trim()).filter(Boolean);
  if (subpaths.length < 2) return svg; // nothing to usefully split/filter

  const EDGE_TOLERANCE = 0.06; // within 6% of the canvas dimension counts as "touching" that edge
  const kept: string[] = [];
  for (const sub of subpaths) {
    const nums = (sub.match(/-?\d+\.?\d*/g) || []).map(Number);
    if (nums.length < 4) { kept.push(sub); continue; }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i + 1 < nums.length; i += 2) {
      minX = Math.min(minX, nums[i]); maxX = Math.max(maxX, nums[i]);
      minY = Math.min(minY, nums[i + 1]); maxY = Math.max(maxY, nums[i + 1]);
    }
    const touchesLeft = minX <= width * EDGE_TOLERANCE;
    const touchesRight = maxX >= width * (1 - EDGE_TOLERANCE);
    const touchesTop = minY <= height * EDGE_TOLERANCE;
    const touchesBottom = maxY >= height * (1 - EDGE_TOLERANCE);
    const isFullCanvasFrame = touchesLeft && touchesRight && touchesTop && touchesBottom;
    if (!isFullCanvasFrame) kept.push(sub);
  }
  // Never end up with nothing to draw — if filtering removed everything
  // (a pathological case), fall back to the original unfiltered path.
  const finalSubpaths = kept.length > 0 ? kept : subpaths;

  const pathsMarkup = finalSubpaths.map((d) => `<path d="${d}"/>`).join("");
  return svg.replace(/<path[^>]*\sd="[^"]+"[^/]*\/?>/, pathsMarkup);
}
