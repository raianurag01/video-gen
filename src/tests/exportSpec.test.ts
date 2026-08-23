import test from "node:test";
import assert from "node:assert/strict";
import { EXPORT_PRESETS, estimateGifMegabytes, getExportPreset, planExport } from "../pipeline/exportSpec";

const plan = (req: Parameters<typeof planExport>[0]) => planExport(req, "in.mp4", "out");
const argStr = (req: Parameters<typeof planExport>[0]) => plan(req).args.join(" ");

test("export planning", async (t) => {
  // Both codecs reject an odd width, and the failure is at encode time — long
  // after the user has walked away.
  await t.test("an odd width is rounded down, and said so", () => {
    const p = plan({ format: "mp4", width: 541 });
    assert.match(p.args.join(" "), /scale=540:-2/);
    assert.match(p.notes.join(" "), /odd width/);
  });

  await t.test("width is clamped to something encodable", () => {
    assert.match(argStr({ format: "mp4", width: 1 }), /scale=64:-2/);
    assert.match(argStr({ format: "mp4", width: 99999 }), /scale=3840:-2/);
  });

  // VP9's useful CRF range runs to ~63 while x264 stops at 51. One number sent
  // to both gives a fine MP4 and a smeared WebM.
  await t.test("quality maps onto each codec's own scale", () => {
    const mp4 = plan({ format: "mp4", width: 1080, quality: 100 }).args;
    const webm = plan({ format: "webm", width: 1080, quality: 0 }).args;
    assert.equal(mp4[mp4.indexOf("-crf") + 1], "16");
    assert.equal(webm[webm.indexOf("-crf") + 1], "63");
  });

  await t.test("higher quality always means a lower crf", () => {
    const crf = (f: "mp4" | "webm", quality: number) => {
      const a = plan({ format: f, width: 720, quality }).args;
      return Number(a[a.indexOf("-crf") + 1]);
    };
    for (const f of ["mp4", "webm"] as const) {
      assert.ok(crf(f, 90) < crf(f, 50), `${f}: q90 should beat q50`);
      assert.ok(crf(f, 50) < crf(f, 20), `${f}: q50 should beat q20`);
    }
  });

  // Without -b:v 0 VP9 treats CRF as a ceiling on a bitrate-targeted encode and
  // the quality setting quietly does almost nothing.
  await t.test("VP9 gets constant-quality mode, not a silent bitrate target", () => {
    const a = plan({ format: "webm", width: 960 }).args;
    assert.equal(a[a.indexOf("-b:v") + 1], "0");
  });

  await t.test("MP4 starts playing before it finishes downloading", () => {
    assert.match(argStr({ format: "mp4", width: 1080 }), /-movflags \+faststart/);
  });
});

test("GIF is a format with real limits", async (t) => {
  // GIF89a has no audio track. Asking for one is a fact to report, not a
  // setting to honour.
  await t.test("audio is dropped and the reason given", () => {
    const p = plan({ format: "gif", width: 640, audio: true });
    assert.ok(p.args.includes("-an"));
    assert.match(p.notes.join(" "), /cannot carry an audio track/);
  });

  // A per-frame palette makes the background shimmer between frames, which is
  // the single most recognisable way a generated GIF looks cheap.
  await t.test("one global palette, generated and applied in a single decode", () => {
    const f = argStr({ format: "gif", width: 640 });
    assert.match(f, /split\[a\]\[b\]/);
    assert.match(f, /palettegen=max_colors=256:stats_mode=diff\[p\]/);
    assert.match(f, /\[b\]\[p\]paletteuse/);
  });

  await t.test("it loops forever", () => {
    const a = plan({ format: "gif", width: 640 }).args;
    assert.equal(a[a.indexOf("-loop") + 1], "0");
  });

  // GIF stores every frame whole, so framerate is the main lever on size.
  await t.test("framerate defaults low, and says why", () => {
    const p = plan({ format: "gif", width: 640 });
    assert.match(p.args.join(" "), /fps=12/);
    assert.match(p.notes.join(" "), /12fps/);
  });

  await t.test("an oversized GIF is flagged rather than refused", () => {
    assert.match(plan({ format: "gif", width: 1200 }).notes.join(" "), /large for a GIF/);
    assert.equal(plan({ format: "gif", width: 640 }).notes.filter((n) => /large for a GIF/.test(n)).length, 0);
  });
});

test("the offered presets", async (t) => {
  await t.test("every preset plans without a note about its own defaults", () => {
    for (const p of EXPORT_PRESETS) {
      const planned = planExport(p.request, "in.mp4", "out");
      assert.ok(planned.args.length > 0, p.id);
      assert.ok(planned.extension.startsWith("."), p.id);
      assert.equal(planned.notes.filter((n) => /rounded|large for a GIF/.test(n)).length, 0, `${p.id}: ${planned.notes}`);
    }
  });

  // The recommendation, encoded: a GIF of the same clip is routinely an order
  // of magnitude larger, so WebM is offered first and GIF is the fallback for
  // places that will only take an image file.
  await t.test("WebM is offered ahead of GIF for the web loop", () => {
    const ids = EXPORT_PRESETS.map((p) => p.id);
    assert.ok(ids.indexOf("web_loop_webm") < ids.indexOf("web_loop_gif"));
  });

  await t.test("both loop presets are silent", () => {
    assert.equal(getExportPreset("web_loop_webm")!.request.audio, false);
    assert.ok(planExport(getExportPreset("web_loop_gif")!.request, "i", "o").args.includes("-an"));
  });

  await t.test("an unknown preset id resolves to nothing rather than a default", () => {
    assert.equal(getExportPreset("nope"), undefined);
  });
});

// Calibrated against a real export: 21.0s at 640px/12fps produced 80.3MB. That
// number is the whole reason this warning exists — 80MB is not a "large" web
// asset, it is an unusable one, and only arithmetic can say so before spending
// two minutes producing it.
test("GIF size warning", async (t) => {
  await t.test("the estimate matches the measured export", () => {
    const mb = estimateGifMegabytes(21, 640, 12);
    assert.ok(Math.abs(mb - 80) < 12, `${mb}MB vs 80.3MB measured`);
  });

  // Every frame is stored whole, so both scale close to linearly — unlike a
  // video codec, where a static shot costs almost nothing per extra second.
  await t.test("size scales with pixels and framerate", () => {
    assert.ok(estimateGifMegabytes(5, 1280, 12) > estimateGifMegabytes(5, 640, 12) * 3);
    assert.ok(estimateGifMegabytes(5, 640, 24) > estimateGifMegabytes(5, 640, 12) * 1.9);
  });

  await t.test("a long clip is warned about, with the number and a way out", () => {
    const p = planExport({ format: "gif", width: 640, fps: 12, sourceSeconds: 21 }, "i", "o");
    const note = p.notes.find((n) => /roughly/.test(n));
    assert.ok(note, p.notes.join(" | "));
    assert.match(note!, /MB/);
    assert.match(note!, /WebM|trim/);
  });

  // A short loop at the preset's own width has to pass silently, or the warning
  // is noise. This is also why the GIF preset is 480px and not 640: at 640 even
  // three seconds lands near 11MB and the preset could never produce a usable
  // file.
  await t.test("a short loop at the preset width passes without complaint", () => {
    const p = planExport({ format: "gif", width: 480, fps: 12, sourceSeconds: 3 }, "i", "o");
    assert.equal(p.notes.filter((n) => /roughly/.test(n)).length, 0, p.notes.join(" | "));
  });

  await t.test("the same length at 640px does warn", () => {
    const p = planExport({ format: "gif", width: 640, fps: 12, sourceSeconds: 3 }, "i", "o");
    assert.equal(p.notes.filter((n) => /roughly/.test(n)).length, 1);
  });

  await t.test("no warning is invented when the length is unknown", () => {
    const p = planExport({ format: "gif", width: 640, fps: 12 }, "i", "o");
    assert.equal(p.notes.filter((n) => /roughly/.test(n)).length, 0);
  });

  await t.test("MP4 and WebM are never warned about on length", () => {
    for (const format of ["mp4", "webm"] as const) {
      const p = planExport({ format, width: 1080, sourceSeconds: 600 }, "i", "o");
      assert.equal(p.notes.filter((n) => /roughly/.test(n)).length, 0, format);
    }
  });
});
