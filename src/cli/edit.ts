import "dotenv/config";
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { probeMedia, generateProxy, detectSceneChanges } from "../services/mediaProbe";
import { reframeVideo, geminiVisionDetector } from "../services/reframe";
import { transcribeMedia } from "../services/transcribe";
import { VideoRenderer, type NarrationOutput } from "../services/videoRenderer";
import { resolveRenderPreset } from "../services/renderPresets";
import { planTimelineRender } from "../pipeline/timelineCompiler";
import { applyOps, timelineDuration, type Timeline, type SourceSegment } from "../pipeline/timeline";
import { sentenceBoundaries, findSilences, type Transcript } from "../pipeline/transcript";
import { detectFiller, summarizeFiller, planRangeRemoval } from "../pipeline/editPasses";
import { pricingCatalog, inr } from "../core/pricingCatalog";

// ─────────────────────────────────────────────────────────────────────────────
// Give it a raw video, get an edited one back.
//
//   npm run edit -- --input "D:/clips/raw.mp4" --vertical --title "Anurag Rai"
//
// Everything is opt-in and everything that costs money says so before it runs.
// ─────────────────────────────────────────────────────────────────────────────

interface Args {
  input: string;
  out: string;
  vertical: boolean;
  fit: "crop" | "fit-blur";
  track: boolean;
  transcribe: boolean;
  removeFiller: boolean;
  title?: string;
  subtitle?: string;
  grade: boolean;
  push: boolean;
  trimStart: number;
  trimEnd: number;
  quality: "fast" | "hq";
  effects: string[];
  punch: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const has = (flag: string) => argv.includes(flag);
  // Repeatable flags: collect every occurrence, not just the first.
  const getAll = (flag: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && i + 1 < argv.length) out.push(argv[i + 1]);
    }
    return out;
  };
  const input = get("--input") ?? get("-i");
  if (!input) {
    console.error(`
Usage: npm run edit -- --input <video> [options]

  --input, -i <path>   Raw video to edit (required)
  --out <dir>          Where to write (default: ./test-output)
  --vertical           Reframe to 9:16 for Reels/Shorts
  --fit <mode>         crop | fit-blur   (default: fit-blur — keeps the whole
                       frame; use crop only when the subject is centred)
  --track              Follow the subject when cropping instead of holding a
                       static centre crop. Uses Gemini vision on sampled
                       frames, so it COSTS MONEY. Only affects --fit crop.
  --transcribe         Transcribe the audio (COSTS MONEY, about Rs 8.65/hour)
  --remove-filler      Cut "um"/"uh" and long pauses (implies --transcribe)
  --title <text>       Lower-third title
  --subtitle <text>    Lower-third subtitle
  --grade              Gentle contrast/saturation lift
  --push               Slow Ken Burns push in
  --trim-start <sec>   Drop this many seconds from the head
  --trim-end <sec>     Drop this many seconds from the tail
  --quality <q>        fast | hq  (default: hq)
  --punch              Auto-place a zoom punch on every scene change. This is
                       what a human editor does to re-energise a cut, and it
                       needs no transcript and costs nothing.
  --effect <spec>      Add any effect from the registry. Repeatable.
                       Syntax:  type@at:duration:key=val,key=val
                       Examples:
                         --effect "zoom_punch@3:0.5:scale=1.35"
                         --effect "vignette@0:22:strength=0.6"
                         --effect "callout@6:2.5:label=SIX!,x=0.6,y=0.3,style=circle"
                         --effect "quote_card@9:4:quote=Out thodi na honge,attribution=Dhoni"
                         --effect "progress_bar@0:22:position=top"
                       Available: zoom_punch ken_burns desaturate vignette grade
                                  lower_third callout counter quote_card progress_bar
`.trim());
    process.exit(1);
  }
  return {
    input: path.resolve(input),
    out: path.resolve(get("--out") ?? "./test-output"),
    vertical: has("--vertical"),
    fit: (get("--fit") as Args["fit"]) ?? "fit-blur",
    track: has("--track"),
    transcribe: has("--transcribe") || has("--remove-filler"),
    removeFiller: has("--remove-filler"),
    title: get("--title"),
    subtitle: get("--subtitle"),
    grade: has("--grade"),
    push: has("--push"),
    trimStart: Number(get("--trim-start") ?? 0),
    trimEnd: Number(get("--trim-end") ?? 0),
    quality: (get("--quality") as Args["quality"]) ?? "hq",
    effects: getAll("--effect"),
    punch: has("--punch"),
  };
}


/**
 * Parses "type@at:duration:key=val,key=val" into an effect.
 *
 * The registry already validates params, so this only has to get the shape
 * right and coerce the obvious numerics — a string that looks like a number
 * becomes one, everything else stays text so labels and quotes survive.
 */
export function parseEffectSpec(spec: string): { type: string; at: number; duration?: number; params: Record<string, unknown> } {
  const at_ = spec.indexOf("@");
  if (at_ === -1) throw new Error(`--effect "${spec}": expected type@at[:duration[:params]]`);
  const type = spec.slice(0, at_).trim();
  if (!type) throw new Error(`--effect "${spec}": missing effect type`);

  // Only split the timing prefix on ":" — params may contain colons in text.
  const rest = spec.slice(at_ + 1);
  const p1 = rest.indexOf(":");
  const atStr = p1 === -1 ? rest : rest.slice(0, p1);
  const afterAt = p1 === -1 ? "" : rest.slice(p1 + 1);
  const p2 = afterAt.indexOf(":");
  const durStr = p2 === -1 ? afterAt : afterAt.slice(0, p2);
  const paramStr = p2 === -1 ? "" : afterAt.slice(p2 + 1);

  const at = Number(atStr);
  if (!Number.isFinite(at)) throw new Error(`--effect "${spec}": "${atStr}" is not a time in seconds`);
  const duration = durStr.trim() === "" ? undefined : Number(durStr);
  if (duration !== undefined && !Number.isFinite(duration)) {
    throw new Error(`--effect "${spec}": "${durStr}" is not a duration in seconds`);
  }

  const params: Record<string, unknown> = {};
  if (paramStr.trim()) {
    for (const pair of paramStr.split(",")) {
      const eq = pair.indexOf("=");
      if (eq === -1) throw new Error(`--effect "${spec}": "${pair}" is not key=value`);
      const k = pair.slice(0, eq).trim();
      const raw = pair.slice(eq + 1).trim();
      params[k] = raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
    }
  }
  return { type, at, duration, params };
}

const step = (n: number, msg: string) => console.log(`\n[${n}] ${msg}`);

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.input)) throw new Error(`No such file: ${args.input}`);
  fs.mkdirSync(args.out, { recursive: true });
  const work = path.join(args.out, ".work");
  fs.mkdirSync(work, { recursive: true });

  let spentInr = 0;
  const t0 = Date.now();

  // ── 1. Inspect
  step(1, "Reading the source");
  const info = probeMedia(args.input);
  console.log(`    ${info.width}x${info.height} @${info.fps}fps  ${info.durationSeconds.toFixed(2)}s  ` +
    `${(info.sizeBytes / 1024 / 1024).toFixed(1)}MB  audio=${info.hasAudio ? "yes" : "NO"}` +
    (info.rotationDegrees ? `  rotation=${info.rotationDegrees}deg` : ""));

  const scenes = await detectSceneChanges(args.input).catch(() => [] as number[]);
  console.log(`    scene changes: ${scenes.length ? scenes.map((s) => s.toFixed(1)).join(", ") : "none (single shot)"}`);

  // ── 2. Transcribe (optional, costs money)
  let transcript: Transcript | null = null;
  if (args.transcribe) {
    if (!info.hasAudio) {
      console.log("\n[2] Skipping transcription — this file has no audio track.");
    } else {
      const est = pricingCatalog.calculateCost("xai", "stt", info.durationSeconds).costInr;
      step(2, `Transcribing (estimated ${inr(est)})`);
      transcript = await transcribeMedia(args.input, { workDir: work });
      spentInr += est;
      console.log(`    ${transcript.words.length} words: "${transcript.text.slice(0, 110)}${transcript.text.length > 110 ? "..." : ""}"`);
      console.log(`    ${sentenceBoundaries(transcript).length} cut points, ${findSilences(transcript, 0.5).length} silences`);
    }
  }

  // ── 3. Trim FIRST, then reframe.
  // Reframing is a full re-encode. On a 5-minute source where only 20 seconds
  // are wanted, reframing before trimming spends minutes on footage that is
  // about to be thrown away.
  let working = args.input;
  const wantsTrim = args.trimStart > 0 || args.trimEnd > 0;
  if (wantsTrim) {
    const from = Math.max(0, args.trimStart);
    const to = Math.max(from + 0.5, info.durationSeconds - Math.max(0, args.trimEnd));
    step(3, `Trimming to ${from.toFixed(2)}-${to.toFixed(2)}s (${(to - from).toFixed(2)}s)`);
    const cut = path.join(work, "trimmed.mp4");
    spawnSync("ffmpeg", [
      "-y", "-ss", from.toFixed(3), "-t", (to - from).toFixed(3),
      "-i", args.input,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
      ...(info.hasAudio ? ["-c:a", "aac", "-b:a", "192k"] : []),
      cut,
    ], { stdio: "pipe" });
    if (!fs.existsSync(cut)) throw new Error("trim failed");
    working = cut;
  }

  if (args.vertical) {
    step(args.vertical && wantsTrim ? 3.5 : 3, `Reframing to 9:16 (${args.fit})`);
    const vert = path.join(work, "vertical.mp4");
    // A static centre crop is the default because it costs nothing and never
    // drifts. --track pays for vision to follow the subject, which only matters
    // in crop mode: fit-blur keeps the whole frame and never needs to aim.
    const tracking = args.track && args.fit === "crop";
    if (args.track && !tracking) {
      console.log("    --track ignored: it only applies to --fit crop");
    }
    const res = await reframeVideo(working, vert, {
      mode: args.fit,
      targetSize: { width: 1080, height: 1920 },
      ...(tracking ? { detector: geminiVisionDetector() } : {}),
    });
    console.log(`    subject detector: ${res.detector}`);
    working = vert;
    console.log(`    -> ${probeMedia(vert).width}x${probeMedia(vert).height}`);
  }

  // ── 4. Build the timeline
  step(4, "Building the edit");
  const src = probeMedia(working);
  // Trimming already happened on the file itself, so the segment is the whole clip.
  const inPoint = 0;
  const outPoint = src.durationSeconds;

  let timeline: Timeline = {
    version: 1,
    segments: [{
      kind: "source", id: "clip", srcPath: working,
      inPoint, outPoint, srcDuration: src.durationSeconds, audioOffset: 0,
    }],
    effects: [],
    transitions: [],
  };
  console.log(`    segment: ${outPoint.toFixed(2)}s`);

  // Filler removal needs a transcript, and its timings are in SOURCE time.
  if (args.removeFiller && transcript) {
    const ranges = detectFiller(transcript, { maxPauseSeconds: 1.0 });
    const sum = summarizeFiller(ranges);
    if (ranges.length) {
      timeline = applyOps(timeline, planRangeRemoval(timeline, "clip", ranges));
      console.log(`    removed ${sum.fillerWordCount} filler + ${sum.pauseCount} pause = ${sum.removedSeconds}s`);
    } else {
      console.log("    nothing worth cutting — no filler or long pauses found");
    }
  }

  const span = timelineDuration(timeline);
  const target = timeline.segments[0].id;
  const ops: Parameters<typeof applyOps>[1] = [];
  if (args.grade) {
    ops.push({ op: "addEffect", effect: { target, type: "grade", at: 0, duration: span,
      params: { contrast: 1.08, saturation: 1.15, brightness: 0.03 } } });
  }
  if (args.push) {
    ops.push({ op: "addEffect", effect: { target, type: "ken_burns", at: 0, duration: span,
      params: { fromScale: 1.0, toScale: 1.06, direction: "in" } } });
  }
  if (args.title) {
    ops.push({ op: "addEffect", effect: { target, type: "lower_third", at: 0.4,
      duration: Math.min(4, span - 0.5),
      params: { title: args.title, subtitle: args.subtitle ?? "" } } });
  }
  // Auto punch-ins on scene changes. Scene times are in SOURCE time, so they
  // must be rebased onto the trimmed clip and dropped if they fall outside it.
  if (args.punch) {
    const offset = args.trimStart > 0 ? args.trimStart : 0;
    const local = scenes.map((t) => t - offset).filter((t) => t > 0.2 && t < span - 0.5);
    for (const t of local) {
      ops.push({ op: "addEffect", effect: { target, type: "zoom_punch", at: Number(t.toFixed(3)),
        duration: 0.5, params: { scale: 1.18 } } });
    }
    console.log(`    punch-ins: ${local.length}${local.length ? ` at ${local.map((t) => t.toFixed(1)).join("s, ")}s` : " (no scene changes inside the trim)"}`);
  }

  // Anything the caller asked for by hand, last so it can layer over the rest.
  for (const spec of args.effects) {
    const e = parseEffectSpec(spec);
    ops.push({ op: "addEffect", effect: {
      target, type: e.type as never, at: e.at,
      ...(e.duration !== undefined ? { duration: e.duration } : {}),
      params: e.params as never,
    } });
  }

  if (ops.length) {
    // applyOps validates against the registry and rejects the whole batch on a
    // bad effect, so a typo in --effect fails loudly instead of rendering 20
    // minutes of video without the thing that was asked for.
    timeline = applyOps(timeline, ops);
    const byLane = timeline.effects.map((e) => `${e.type}@${e.at}s`);
    console.log(`    ${timeline.effects.length} effect(s): ${byLane.join(", ")}`);
  } else {
    console.log("    no effects requested — output will be a straight trim/reframe");
  }

  // ── 5. Render
  step(5, "Rendering");
  const preset = resolveRenderPreset(args.vertical ? "9:16" : "16:9", args.quality);
  const cacheDir = path.join(work, "chunks");
  const plan = planTimelineRender(timeline, { cacheDir, preset });
  const finalPath = path.join(args.out, `edited_${path.parse(args.input).name}.mp4`);
  const renderer = new VideoRenderer({});

  // The silent track must match the edit EXACTLY. The frame-locked renderer
  // takes its frame count from the audio duration, so a track rounded up to the
  // next second silently stretches the output — a 7.52s edit rendered as 9.00s.
  const silence = path.join(work, `silence_${span.toFixed(3)}.mp3`);
  if (!fs.existsSync(silence)) {
    spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
      "-t", span.toFixed(3), "-q:a", "9", silence], { stdio: "pipe" });
  }
  const emptyNarration: NarrationOutput = { style: "", lines: [], totalEstimatedSeconds: 0 };

  await renderer.renderTimeline(plan, {
    cacheDir, finalOutputPath: finalPath, preset,
    renderGenerated: async () => { throw new Error("no generated scenes in this edit"); },
    renderSourceComposite: async (unit, outPath) => {
      const seg = unit.segment as SourceSegment;
      const scene = { sceneId: 0, text: "", visualCue: "", durationEstimate: unit.durationSeconds,
        actionMarker: "none" as const, transitionIn: "cut" as const };
      await renderer.renderSceneChunk(scene, silence, outPath, emptyNarration, null, [scene],
        undefined, path.resolve(__dirname, "../web/source.html"), preset,
        ["#0d0d1a", "#FFE31A"], undefined, unit.stageEffects,
        { sourceVideoPath: seg.srcPath, sourceInPoint: seg.inPoint, sourceDuration: unit.durationSeconds });
    },
  });

  // A small proxy alongside, so it can be scrubbed without a 4K decode.
  const proxy = path.join(args.out, `preview_${path.parse(args.input).name}.mp4`);
  await generateProxy(finalPath, proxy, { height: 720 }).catch(() => null);

  const outInfo = probeMedia(finalPath);
  console.log(`\n${"=".repeat(64)}`);
  console.log(`DONE in ${((Date.now() - t0) / 1000).toFixed(1)}s   spent: ${inr(spentInr)}`);
  console.log(`${"=".repeat(64)}`);
  console.log(`\n  Edited video : ${finalPath}`);
  console.log(`  ${outInfo.width}x${outInfo.height}  ${outInfo.durationSeconds.toFixed(2)}s  ${(outInfo.sizeBytes / 1024 / 1024).toFixed(1)}MB`);
  if (fs.existsSync(proxy)) console.log(`  Quick preview: ${proxy}`);
  console.log(`\n  Watch it:`);
  console.log(`    start "" "${finalPath}"                (Windows default player)`);
  console.log(`    npm run dev  ->  http://localhost:3000/files?path=${encodeURIComponent(finalPath)}`);
  console.log();
}

main().catch((err) => {
  console.error(`\nFAILED: ${(err as Error).message}`);
  process.exit(1);
});
