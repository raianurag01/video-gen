// Captions for segments that never touch the browser stage.
//
// Karaoke subtitles are drawn by the stage pages, and an image segment is
// composed entirely in ffmpeg — so the newest and most flexible path produced
// video with no captions at all, on the two platforms where most people watch
// with the sound off. That gap was the single largest thing between this tool
// and Instagram.
//
// ASS rather than drawtext. drawtext would need one filter per word with an
// `enable=between(t,..)` expression each, hand-rolled wrapping, and its own
// escaping rules; libass does karaoke, wrapping, outlines and margins natively
// in one filter, and this ffmpeg build has it.
//
// Pure: builds the subtitle file as a string. Nothing here touches ffmpeg or
// the filesystem, so the timing arithmetic — the part that is actually easy to
// get wrong — is testable without rendering.

export interface CaptionWord {
  text: string;
  /** Seconds from the START OF THE SEGMENT, not from the start of the film. */
  start: number;
  end: number;
}

export interface CaptionInput {
  text: string;
  /** Word-level timings, when the TTS returned them. */
  words?: CaptionWord[];
}

export interface CaptionStyle {
  /** Frame the subtitle is authored against. Must match the render, or libass scales it wrongly. */
  width: number;
  height: number;
  fontName: string;
  /** As a fraction of frame height, so one style works at any resolution. */
  fontScale: number;
  /** Distance from the bottom edge, as a fraction of frame height. */
  marginVScale: number;
  /** Side margins, as a fraction of frame width. */
  marginHScale: number;
  /** Words not yet spoken. */
  unsungColour: string;
  /** Words being and already spoken. */
  sungColour: string;
  outlineColour: string;
  /**
   * Characters per line. Derived from geometry by captionStyleFor rather than
   * fixed, because a constant cannot be right at two resolutions: the first
   * value tried here was 26, and at a 105px font in a 1080-wide frame that line
   * ran off both edges of the video.
   */
  maxCharsPerLine: number;
}

export const DEFAULT_CAPTION_STYLE: Omit<CaptionStyle, "width" | "height" | "maxCharsPerLine"> = {
  fontName: "Arial",
  // ~5.5% of frame height. On a 1920-tall frame that is a 105px line, which is
  // the size short-form captions actually use — small text is the commonest way
  // burned-in captions fail on a phone.
  fontScale: 0.055,
  // Clear of the platform UI. Instagram and TikTok both overlay controls and
  // captions across the bottom ~15%, so sitting lower than this gets covered.
  marginVScale: 0.16,
  marginHScale: 0.08,
  unsungColour: "&H00FFFFFF",  // white, ASS is &HAABBGGRR
  sungColour: "&H0000D7FF",    // amber
  outlineColour: "&H00000000", // black
};

/**
 * Lines visible at once.
 *
 * Two. Short-form captions are read at a glance, and a taller block covers the
 * very picture it is captioning — the first render put five lines over a
 * three-second shot.
 */
export const MAX_LINES_ON_SCREEN = 2;

/** ASS timestamp: H:MM:SS.cc — centiseconds, not milliseconds. */
export function assTime(seconds: number): string {
  const t = Math.max(0, seconds);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const cs = Math.round((t - Math.floor(t)) * 100);
  // Rounding can carry to 100 centiseconds, which is not a legal value.
  const [ss, ccs] = cs === 100 ? [s + 1, 0] : [s, cs];
  return `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(ccs).padStart(2, "0")}`;
}

/**
 * Escapes text for an ASS dialogue line.
 *
 * Braces open an override block and a backslash starts a tag, so an unescaped
 * one silently eats the rest of the line rather than erroring — a caption
 * containing "{" would just vanish from the video.
 */
export function escapeAss(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/\r?\n/g, "\\N");
}

/**
 * Breaks a caption into lines short enough to read.
 *
 * A single long line shrinks to fit the frame and becomes unreadable on a
 * phone. Two short lines at full size beat one long line every time, which is
 * why the limit is on characters rather than on pixels.
 */
export function wrapWords(words: string[], maxChars: number): string[][] {
  const lines: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const w of words) {
    const add = current.length === 0 ? w.length : w.length + 1;
    if (current.length > 0 && length + add > maxChars) {
      lines.push(current);
      current = [w];
      length = w.length;
    } else {
      current.push(w);
      length += add;
    }
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

function header(style: CaptionStyle): string {
  const fontSize = Math.round(style.height * style.fontScale);
  const marginV = Math.round(style.height * style.marginVScale);
  const marginH = Math.round(style.width * style.marginHScale);
  // Outline scaled to the type, or it disappears at large sizes and swamps the
  // glyphs at small ones. Contrast against an arbitrary photograph is the whole
  // job of the outline.
  const outline = Math.max(2, Math.round(fontSize * 0.09));
  const shadow = Math.max(0, Math.round(fontSize * 0.03));

  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    // 0 = libass wraps to the margins itself. The line splitting below sizes
    // lines for karaoke grouping; this is the safety net that catches anything
    // the character estimate underestimates, so a long word can never push text
    // off the edge of the frame.
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    // Must match the render exactly. libass scales everything from these, so a
    // mismatch silently renders the type at the wrong size.
    `PlayResX: ${style.width}`,
    `PlayResY: ${style.height}`,
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // Alignment 2 = bottom centre. Primary is the SUNG colour and Secondary the
    // unsung one: \k reveals from secondary to primary as it plays.
    `Style: Cap,${style.fontName},${fontSize},${style.sungColour},${style.unsungColour},${style.outlineColour},&H00000000,-1,0,0,0,100,100,0,0,1,${outline},${shadow},2,${marginH},${marginH},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");
}

/**
 * An ASS subtitle file for one segment.
 *
 * Times are relative to the SEGMENT, because each segment is rendered as its
 * own chunk before anything is concatenated. Handing this absolute film time
 * would put every caption on the first clip.
 *
 * Returns null when there is nothing to draw, so a caller can skip the filter
 * entirely rather than paying for a pass that renders empty.
 */
export function buildAss(
  caption: CaptionInput,
  durationSeconds: number,
  style: CaptionStyle
): string | null {
  const plain = caption.text.trim();
  if (!plain) return null;

  const lines: string[] = [header(style)];

  const timed = (caption.words ?? []).filter((w) => w.text.trim().length > 0);

  if (timed.length === 0) {
    // No word timings. Showing the whole caption at once produced a five-line
    // block over a three-second shot — a wall of text that covers the very
    // picture it captions. Instead the lines are grouped and paced evenly
    // across the shot, which is what the alignment would have done had the TTS
    // returned one.
    const wrapped = wrapWords(plain.split(/\s+/), style.maxCharsPerLine);
    const chunks: string[][] = [];
    for (let i = 0; i < wrapped.length; i += MAX_LINES_ON_SCREEN) {
      chunks.push(wrapped.slice(i, i + MAX_LINES_ON_SCREEN).map((l) => l.join(" ")));
    }
    const per = durationSeconds / Math.max(1, chunks.length);
    chunks.forEach((chunk, i) => {
      const text = chunk.map(escapeAss).join("\\N");
      const end = Math.min(durationSeconds, (i + 1) * per);
      lines.push(`Dialogue: 0,${assTime(i * per)},${assTime(end)},Cap,,0,0,0,,${text}`);
    });
    return lines.join("\n");
  }

  // Karaoke. \k is a duration in CENTISECONDS for the syllable that follows,
  // and libass accumulates them — so each word's tag is its own length, not its
  // offset. Getting that wrong makes the highlight accelerate away from the
  // voice.
  const wrapped = wrapWords(timed.map((w) => w.text), style.maxCharsPerLine);

  let cursor = 0;
  let idx = 0;
  for (const lineWords of wrapped) {
    const slice = timed.slice(idx, idx + lineWords.length);
    idx += lineWords.length;
    if (slice.length === 0) continue;

    const start = Math.max(0, Math.min(slice[0].start, durationSeconds));
    const end = Math.max(start, Math.min(slice[slice.length - 1].end, durationSeconds));

    // Any gap before the first word is silence; hold the line from its own
    // start rather than paying for it out of the first word's highlight.
    const parts: string[] = [];
    let prevEnd = start;
    for (const w of slice) {
      const lead = Math.max(0, w.start - prevEnd);
      if (lead > 0.01) parts.push(`{\\k${Math.round(lead * 100)}}`);
      const dur = Math.max(0.01, Math.min(w.end, durationSeconds) - Math.max(w.start, prevEnd));
      parts.push(`{\\k${Math.round(dur * 100)}}${escapeAss(w.text)} `);
      prevEnd = Math.max(prevEnd, w.end);
    }

    lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Cap,,0,0,0,,${parts.join("").trimEnd()}`);
    cursor = end;
  }
  void cursor;

  return lines.join("\n");
}

/**
 * Characters that fit one line at this geometry.
 *
 * Bold sans-serif averages roughly 0.52 em per glyph across normal prose — wide
 * letters and narrow ones broadly cancel. Multiplying by the usable width
 * (frame minus both side margins) gives a limit that holds at any resolution,
 * which a constant cannot.
 */
export function charsPerLine(width: number, height: number, fontScale: number, marginHScale: number): number {
  const fontSize = height * fontScale;
  const usable = width * (1 - 2 * marginHScale);
  const perGlyph = fontSize * 0.52;
  return Math.max(8, Math.floor(usable / perGlyph));
}

export function captionStyleFor(
  width: number,
  height: number,
  overrides: Partial<Omit<CaptionStyle, "width" | "height">> = {}
): CaptionStyle {
  const base = { ...DEFAULT_CAPTION_STYLE, ...overrides };
  return {
    width,
    height,
    ...base,
    maxCharsPerLine:
      overrides.maxCharsPerLine ?? charsPerLine(width, height, base.fontScale, base.marginHScale),
  };
}

/**
 * Character-level TTS alignment to word timings.
 *
 * ElevenLabs returns a start and end for every CHARACTER, including the spaces.
 * A caption highlights words, so the characters have to be grouped: a word runs
 * from the start of its first character to the end of its last.
 *
 * `offsetSeconds` shifts everything to be relative to the segment. Alignment is
 * relative to its own audio clip, and a segment's clip does not necessarily
 * begin where the segment does.
 */
export function wordsFromCharacterAlignment(
  characters: string[],
  startTimes: number[],
  endTimes: number[],
  offsetSeconds = 0
): CaptionWord[] {
  const words: CaptionWord[] = [];
  let buf = "";
  let bufStart = 0;

  const flush = (endIdx: number) => {
    if (!buf.trim()) { buf = ""; return; }
    words.push({
      text: buf,
      start: Math.max(0, bufStart - offsetSeconds),
      end: Math.max(0, (endTimes[endIdx] ?? bufStart) - offsetSeconds),
    });
    buf = "";
  };

  for (let i = 0; i < characters.length; i++) {
    const ch = characters[i] ?? "";
    if (/\s/.test(ch)) {
      flush(i - 1 >= 0 ? i - 1 : 0);
      continue;
    }
    if (buf === "") bufStart = startTimes[i] ?? 0;
    buf += ch;
  }
  flush(characters.length - 1);

  // A word whose end precedes its start would make libass drop the whole line.
  return words.filter((w) => w.end >= w.start && w.text.trim().length > 0);
}
