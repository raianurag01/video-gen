/**
 * One graph for BOTH crossfades and split-edit audio offsets.
 *
 * These used to be mutually exclusive paths, and the comment claiming a split
 * edit "takes precedence" was documenting a silent quality loss: a timeline
 * carrying a J-cut and a dissolve rendered the J-cut and dropped the dissolve
 * with no warning. They are not competing features — a scene can plainly have
 * both — so they are compiled together.
 *
 * Video: chained xfade, each one starting `overlap` before the running end, so
 * the total shortens by exactly the sum of the overlaps. That subtraction is
 * the same one `timelineDuration()` performs, which is what finally makes the
 * model and the file agree.
 *
 * Audio: each track is delayed to its own segment start and mixed, exactly as
 * the split-edit graph already did. Audio starts are computed against the
 * OVERLAPPED video timeline, or every track after the first dissolve would sit
 * late by the accumulated blend.
 *
 * `normalize=0` on the mix is deliberate and predates this: normalising ducks
 * both tracks precisely where the overlap lives, which is the one place a
 * crossfade must not dip.
 */
export function buildTransitionFilter(
  durations: number[],
  transitions: Array<{ type: string; duration: number } | null>,
  audioOffsets: number[],
  fps = 30
): { filter: string; totalSeconds: number } {
  const n = durations.length;
  const parts: string[] = [];

  const overlapAt = (i: number): number => {
    const t = transitions[i];
    if (!t || t.type === "cut") return 0;
    // Never let a blend eat more than 40% of either neighbour — the same bound
    // applyOps enforces, repeated here because this function is also reachable
    // from the legacy scene path, which has no schema behind it.
    return Math.max(0, Math.min(t.duration, durations[i] * 0.4, durations[i + 1] * 0.4));
  };

  const xfadeName = (type: string): string =>
    type === "wipe" ? "wiperight" : type === "fade_black" ? "fadeblack" : "dissolve";

  // ── Video ────────────────────────────────────────────────────────────────
  //
  // Every input is re-based before it reaches xfade. This is not defensive
  // boilerplate — without it the chain silently loses content. zoompan (which
  // is how ken_burns is rendered) emits frames whose presentation timestamps do
  // not start at zero on a common timebase, and xfade fed such a stream drops
  // everything before the offset: two 2.3s and 2.6s chunks produced 79 frames
  // where 146 were expected. settb pins a shared timebase, setpts re-bases each
  // stream to zero, and fps guarantees the frame counts the offsets assume.
  for (let i = 0; i < n; i++) {
    parts.push(`[${i}:v]settb=AVTB,setpts=PTS-STARTPTS,fps=${fps}[nv${i}]`);
  }

  let vLabel = "nv0";
  let cum = durations[0] ?? 0;
  const starts: number[] = [0];

  for (let i = 1; i < n; i++) {
    const ov = overlapAt(i - 1);
    // The blend actually applied — a cut still costs one frame, and recording 0
    // here would let the audio start a frame later than its picture on every
    // cut, a drift that accumulates through the video.
    const applied = ov <= 0.0005 ? 1 / fps : ov;
    starts.push(cum - applied);
    if (ov <= 0.0005) {
      // A hard cut is a CONCAT, not a very short crossfade.
      //
      // The first attempt faked it as a 1ms xfade so the chain could be uniform.
      // At 30fps that is three hundredths of a frame, and ffmpeg collapsed the
      // whole chain: a six-segment render reported 17.22s in the container while
      // the video stream held 109 frames — 3.6 seconds. Worse, the duration came
      // from the silent audio track, so every duration check passed.
      //
      // Pairwise concat takes two inputs and yields one, exactly like xfade, so
      // the chain stays uniform without inventing a blend that is shorter than a
      // frame.
      // ONE FRAME, not one millisecond and not a concat.
      //
      // 1ms was the first attempt: at 30fps that is three hundredths of a frame,
      // and ffmpeg collapsed the whole chain — a six-segment render reported
      // 17.22s in the container while the video stream held 109 frames. Worse,
      // the duration came from the silent audio track, so every check passed.
      //
      // Pairwise `concat` was the second attempt and ffmpeg rejects it mid-chain
      // (invalid argument) once xfade has changed the stream's timebase. A
      // single-frame fade keeps the chain uniformly xfade, is above the
      // sub-frame limit that broke the first attempt, and is invisible.
      const frame = 1 / fps;
      const out = `v${i}`;
      parts.push(
        `[${vLabel}][nv${i}]xfade=transition=fade:duration=${frame.toFixed(4)}:offset=${Math.max(0, cum - frame).toFixed(4)}[${out}]`
      );
      vLabel = out;
      cum = cum - frame + durations[i];
    } else {
      const out = `v${i}`;
      const t = transitions[i - 1]!;
      parts.push(
        `[${vLabel}][nv${i}]xfade=transition=${xfadeName(t.type)}:duration=${ov.toFixed(3)}:offset=${(cum - ov).toFixed(3)}[${out}]`
      );
      vLabel = out;
      cum = cum - ov + durations[i];
    }
  }

  // ── Audio ────────────────────────────────────────────────────────────────
  const labels: string[] = [];
  for (let i = 0; i < n; i++) {
    const startMs = Math.max(0, Math.round((starts[i] + (audioOffsets[i] ?? 0)) * 1000));
    parts.push(`[${i}:a]adelay=${startMs}|${startMs},aformat=channel_layouts=stereo[sa${i}]`);
    labels.push(`[sa${i}]`);
  }
  parts.push(
    `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest,alimiter=limit=0.95[aout]`
  );

  return { filter: `${parts.join(";")};[${vLabel}]null[vout]`, totalSeconds: cum };
}
