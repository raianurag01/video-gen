import type { TranscriptWord } from "./transcript";

// ─────────────────────────────────────────────────────────────────────────────
// Caption cues for a finished chapter video.
//
// Scene timestamps cannot be trusted for this: the render drops most of the
// planned pauses between scenes, so a 56.4s script plays as a 51.8s video and
// timestamp-based captions drift seconds behind the voice by the end.
//
// Instead the finished video is transcribed, and the SCRIPT's words are laid
// onto the heard words' timings. The text stays exactly what the script says
// (punctuation, casing, "D-E-A-L-E-R") while the timing is whatever the audio
// in the video actually does.
//
// Pure: no network, no ffmpeg.
// ─────────────────────────────────────────────────────────────────────────────

export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}

interface TimedToken {
  text: string;
  start: number | null;
  end: number | null;
  sceneStart: boolean;
}

const MAX_WORDS_PER_CUE = 18;
const MAX_SECONDS_PER_CUE = 7;
const SHORT_TAIL_WORDS = 4;
const MIN_CUE_SECONDS = 0.3;
// How far ahead to look for a script word among the heard words before giving
// up on it. Covers a few misheard or extra words without jumping to a later,
// coincidentally identical word.
const LOOKAHEAD = 6;

const normalize = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Gives each script word the timing of the heard word(s) it matches.
 * Compounds are matched against up to three heard words joined together, so
 * "SIX-LETTER" still lines up with "six" + "letter".
 */
export function alignScriptWords(sceneTexts: string[], heard: TranscriptWord[]): TimedToken[] {
  const heardNorm = heard.map((w) => normalize(w.text));
  const tokens: TimedToken[] = [];
  let cursor = 0;

  for (const sceneText of sceneTexts) {
    const words = sceneText.split(/\s+/).filter(Boolean);
    words.forEach((text, i) => {
      const token: TimedToken = { text, start: null, end: null, sceneStart: i === 0 };
      const target = normalize(text);
      if (target) {
        search: for (let k = cursor; k < Math.min(heard.length, cursor + LOOKAHEAD); k++) {
          let joined = "";
          for (let span = 0; span < 3 && k + span < heard.length; span++) {
            joined += heardNorm[k + span];
            if (joined === target) {
              token.start = heard[k].start;
              token.end = heard[k + span].end;
              cursor = k + span + 1;
              break search;
            }
            if (!target.startsWith(joined)) break;
          }
        }
      }
      tokens.push(token);
    });
  }

  fillMissingTimings(tokens, heard);
  return tokens;
}

/** Spreads unmatched words evenly across the gap between their matched neighbours. */
function fillMissingTimings(tokens: TimedToken[], heard: TranscriptWord[]): void {
  const firstHeard = heard.length ? heard[0].start : 0;
  const lastHeard = heard.length ? heard[heard.length - 1].end : 0;
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].start !== null) { i++; continue; }
    let j = i;
    while (j < tokens.length && tokens[j].start === null) j++;
    const gapStart = i > 0 ? (tokens[i - 1].end as number) : firstHeard;
    const gapEnd = j < tokens.length ? (tokens[j].start as number) : Math.max(gapStart, lastHeard);
    const per = (gapEnd - gapStart) / (j - i);
    for (let k = i; k < j; k++) {
      tokens[k].start = gapStart + per * (k - i);
      tokens[k].end = gapStart + per * (k - i + 1);
    }
    i = j;
  }
}

/**
 * Terminal punctuation ends a caption only when a new sentence follows. An
 * abbreviation such as "Dr." or "Cr." is followed by a lowercase word, and
 * treating it as a sentence end left a lone "Dr." on screen for a third of a
 * second.
 */
function endsSentence(token: TimedToken, next: TimedToken | undefined): boolean {
  if (!/[.?!]["')\]]*$/.test(token.text)) return false;
  if (!next || next.sceneStart) return true;
  return /^["'(\[]*[\p{Lu}\p{N}]/u.test(next.text);
}

function wordsToSentenceEnd(tokens: TimedToken[], from: number): number {
  for (let k = from; k < tokens.length; k++) {
    if (k > from && tokens[k].sceneStart) return k - from;
    if (endsSentence(tokens[k], tokens[k + 1])) return k - from + 1;
  }
  return tokens.length - from;
}

/**
 * Groups timed words into caption lines: a sentence each, split further when
 * one runs long, and never spanning two scenes.
 */
export function buildCaptionCues(sceneTexts: string[], heard: TranscriptWord[]): CaptionCue[] {
  const tokens = alignScriptWords(sceneTexts, heard);
  const cues: CaptionCue[] = [];
  let current: TimedToken[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const start = current[0].start as number;
    const end = Math.max(current[current.length - 1].end as number, start + MIN_CUE_SECONDS);
    cues.push({ start: round(start), end: round(end), text: current.map((t) => t.text).join(" ") });
    current = [];
  };

  tokens.forEach((token, i) => {
    if (token.sceneStart) flush();
    if (current.length > 0) {
      const span = (token.end as number) - (current[0].start as number);
      // A long sentence splits, but not when only a short tail would be left
      // on a line of its own ("…the simple six-letter word" / "that fixes it?").
      const tooLong = current.length >= MAX_WORDS_PER_CUE || span > MAX_SECONDS_PER_CUE;
      if (tooLong && wordsToSentenceEnd(tokens, i) > SHORT_TAIL_WORDS) flush();
    }
    current.push(token);
    if (endsSentence(token, tokens[i + 1])) flush();
  });
  flush();

  // A cue may not end after the next one begins, or players show both at once.
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start, cues[i + 1].start);
  }
  return cues;
}

const round = (s: number): number => Math.round(s * 1000) / 1000;

function vttTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

/** WebVTT, the format Sharpen's smart captions and video players read. */
export function toVtt(cues: CaptionCue[]): string {
  const body = cues
    .map((cue, i) => `${i + 1}\n${vttTime(cue.start)} --> ${vttTime(cue.end)}\n${cue.text.replace(/-->/g, "->")}`)
    .join("\n\n");
  return `WEBVTT\n\n${body}\n`;
}
