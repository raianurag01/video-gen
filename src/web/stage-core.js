/**
 * stage-core.js — the shared timing engine for every stage page.
 *
 * This used to be copy-pasted into index.html, whiteboard.html and
 * typography.html, and had already drifted between them: index drove word
 * highlighting from a rAF loop, while the other two drove it from the audio
 * element's `timeupdate` event, which Chromium fires about FOUR TIMES A SECOND.
 * That is why "kinetic typography" had no per-frame motion in a real render.
 *
 * The core exposes one contract:
 *
 *   const stage = StageCore.init({ onFrame(t, state) { ...draw... } });
 *
 * `onFrame` must be a pure function of `t` (seconds from the start of the
 * scene) — given the same t it must produce the same picture. That is what
 * makes deterministic, frame-locked rendering possible: the renderer can step
 * t forward by exactly 1/fps and screenshot, instead of screen-recording a page
 * playing in wall-clock time and hoping the capture keeps up.
 *
 * Two drive modes:
 *   - realtime  (default): audio plays, rAF advances the clock. What a human
 *     sees when previewing the page directly.
 *   - framelock (window.__FRAME_LOCKED set by the renderer before load): nothing
 *     auto-starts; the renderer calls window.__stage.renderFrame(t) per frame.
 */
(function (global) {
  'use strict';

  /** Convert ElevenLabs character-level alignment into word timings. */
  function parseWordTimings(tsObj) {
    if (!tsObj || !tsObj.characters) return [];
    const chars = tsObj.characters;
    const starts = tsObj.character_start_times_seconds;
    const ends = tsObj.character_end_times_seconds;
    const result = [];
    let buf = '', wStart = null, wEnd = null;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\n') {
        if (buf.trim()) result.push({ word: buf.trim(), start: wStart, end: wEnd });
        buf = ''; wStart = null; wEnd = null;
      } else {
        if (wStart === null) wStart = starts[i];
        wEnd = ends[i];
        buf += ch;
      }
    }
    if (buf.trim()) result.push({ word: buf.trim(), start: wStart, end: wEnd });
    return result;
  }

  /** Flatten narration lines into one ordered word list carrying scene ids. */
  function buildTimedWords(narration, timestamps) {
    const isSceneKeyed = timestamps && !timestamps.characters && typeof timestamps === 'object';
    const out = [];
    for (const line of (narration.lines || [])) {
      const ts = isSceneKeyed ? timestamps[line.sceneId] : timestamps;
      const wt = parseWordTimings(ts);
      const words = String(line.plainText || '').split(/\s+/).filter(Boolean);
      words.forEach((w, i) => {
        out.push({
          text: w,
          sceneId: line.sceneId,
          start: wt[i] ? wt[i].start : null,
          end: wt[i] ? wt[i].end : null,
        });
      });
    }
    return out;
  }

  /** Group into 2-3 word karaoke chunks, never crossing a scene or a long gap. */
  function buildPhraseChunks(timedWords, maxWords, gapSeconds) {
    const chunks = [];
    const chunkIdxOfWord = new Array(timedWords.length).fill(-1);
    const chunkStartWord = [];
    let i = 0;
    while (i < timedWords.length) {
      const sceneId = timedWords[i].sceneId;
      const winStart = timedWords[i].start;
      const chunk = [];
      const startGi = i;
      while (i < timedWords.length && timedWords[i].sceneId === sceneId && chunk.length < maxWords) {
        if (chunk.length >= 2 && timedWords[i].start !== null && winStart !== null &&
            timedWords[i].start - winStart > gapSeconds) break;
        chunkIdxOfWord[i] = chunks.length;
        chunk.push(timedWords[i]);
        i++;
      }
      if (chunk.length > 0) { chunkStartWord.push(startGi); chunks.push(chunk); }
    }
    return { chunks, chunkIdxOfWord, chunkStartWord };
  }

  function groupBySceneId(timedWords) {
    const map = new Map();
    for (const tw of timedWords) {
      if (!map.has(tw.sceneId)) map.set(tw.sceneId, []);
      map.get(tw.sceneId).push(tw);
    }
    return map;
  }

  /**
   * CSS animations and transitions run on the compositor's own clock, not on
   * anything JS controls — so under frame-lock they would either race ahead or
   * sit frozen while we step t forward. Pinning every animation's currentTime to
   * the frame's timestamp makes them advance in lockstep with everything else.
   * This is what lets the whiteboard's animation-delay draw-on effects render
   * deterministically.
   */
  function pinCssAnimations(tSeconds) {
    if (typeof document.getAnimations !== 'function') return;
    const ms = tSeconds * 1000;
    for (const anim of document.getAnimations()) {
      try {
        anim.pause();
        anim.currentTime = ms;
      } catch (e) { /* an animation may be in a state that rejects seeking */ }
    }
  }

  /**
   * Seeded PRNG (mulberry32). Stages MUST use this instead of Math.random for
   * anything that affects pixels — particle positions, grid phases, glitch
   * jitter. Math.random makes the same frame render differently on every run,
   * which defeats the entire point of frame-locked rendering.
   */
  function makeRng(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function init(opts) {
    const options = opts || {};
    const data = global.VIDEO_DATA || {};
    const narration = data.narration || { lines: [] };
    const timestamps = data.timestamps || null;
    const audioPath = data.audioPath || '';

    const timedWords = buildTimedWords(narration, timestamps);
    // A composited source clip has a duration of its own; word timings may not
    // even exist for it, so an explicit override wins.
    const wordMaxTime = timedWords.reduce(function (m, w) {
      return w.end !== null ? Math.max(m, w.end) : m;
    }, 0);
    const maxTime = options.durationOverride || wordMaxTime;
    const bySceneId = groupBySceneId(timedWords);
    const phrases = buildPhraseChunks(
      timedWords,
      options.maxChunkWords || 3,
      options.chunkGapSeconds || 0.6
    );

    const frameLocked = !!global.__FRAME_LOCKED;
    const audio = document.getElementById('narration');

    /** Index of the word being spoken at t, or -1 between words. */
    function activeWordIndexAt(t) {
      for (let i = 0; i < timedWords.length; i++) {
        const w = timedWords[i];
        if (w.start !== null && w.end !== null && t >= w.start && t <= w.end) return i;
      }
      return -1;
    }

    /** Everything a stage needs to draw frame t, derived only from t. */
    function stateAt(t) {
      const gi = activeWordIndexAt(t);
      const word = gi === -1 ? null : timedWords[gi];
      const chunkIdx = gi === -1 ? -1 : phrases.chunkIdxOfWord[gi];
      let wordProgress = 0;
      if (word && word.start !== null && word.end !== null) {
        const dur = word.end - word.start;
        wordProgress = dur > 0 ? Math.min((t - word.start) / dur, 1) : 1;
      }
      return {
        t: t,
        globalWordIndex: gi,
        word: word,
        sceneId: word ? word.sceneId : null,
        speaking: gi !== -1,
        chunkIndex: chunkIdx,
        indexWithinChunk: chunkIdx === -1 ? -1 : gi - phrases.chunkStartWord[chunkIdx],
        indexWithinScene: word ? (bySceneId.get(word.sceneId) || []).indexOf(word) : -1,
        wordProgress: wordProgress,
        progress: maxTime > 0 ? Math.min(t / maxTime, 1) : 0,
        timedWords: timedWords,
        wordsByScene: bySceneId,
        phraseChunks: phrases.chunks,
        duration: maxTime,
      };
    }

    let lastT = 0;
    function renderFrame(t) {
      const dtMs = Math.max(0, (t - lastT) * 1000);
      lastT = t;
      if (frameLocked) pinCssAnimations(t);
      if (options.onFrame) options.onFrame(t, stateAt(t), dtMs);
    }

    /**
     * Async work that must finish BEFORE a frame can be captured — currently
     * seeking a composited <video>. Returns a resolved promise when a stage has
     * nothing to wait for, so the renderer can always await it unconditionally.
     */
    function prepareFrame(t) {
      if (!options.prepareFrame) return Promise.resolve();
      try { return Promise.resolve(options.prepareFrame(t)); }
      catch (e) { return Promise.resolve(); }
    }

    function complete() {
      console.log('RENDER_COMPLETE');
    }

    // ── Realtime drive ──────────────────────────────────────────────────────
    // Word highlighting is driven from rAF, NOT from the audio element's
    // `timeupdate` event — that fires ~4x/second, which is what made the
    // karaoke fill step in visible 250ms jumps on two of the three stages.
    let rafRunning = false;
    let fallbackUsed = false;

    function startAudioLoop() {
      if (rafRunning) return;
      rafRunning = true;
      function loop() {
        if (audio.paused || audio.ended) return;
        renderFrame(audio.currentTime);
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    }

    function startFallbackTimer() {
      if (fallbackUsed || rafRunning) return;
      fallbackUsed = true;
      const totalMs = maxTime > 0 ? maxTime * 1000 + 300 : 5000;
      let elapsed = 0, last = null;
      function tick(ts) {
        if (last === null) last = ts;
        elapsed += ts - last; last = ts;
        renderFrame(elapsed / 1000);
        if (elapsed < totalMs) requestAnimationFrame(tick); else complete();
      }
      requestAnimationFrame(tick);
    }

    function startRealtime() {
      if (audioPath && audio) {
        audio.src = audioPath.indexOf('file://') === 0
          ? audioPath
          : 'file:///' + audioPath.replace(/\\/g, '/');
        audio.addEventListener('play', startAudioLoop);
        audio.addEventListener('ended', complete);
        audio.addEventListener('error', startFallbackTimer);
        audio.addEventListener('canplaythrough', function () {
          audio.play().catch(startFallbackTimer);
        });
        setTimeout(function () {
          if (!rafRunning && audio.readyState < 3) startFallbackTimer();
        }, 3000);
      } else {
        startFallbackTimer();
      }
      setTimeout(function () { if (!audio || !audio.ended) complete(); }, 300000);
    }

    const stage = {
      renderFrame: renderFrame,
      prepareFrame: prepareFrame,
      stateAt: stateAt,
      duration: maxTime,
      timedWords: timedWords,
      wordsByScene: bySceneId,
      phraseChunks: phrases.chunks,
      frameLocked: frameLocked,
      startRealtime: startRealtime,
    };

    global.__stage = stage;

    // Always paint frame 0 so the opening frame is never blank, in either mode.
    renderFrame(0);
    lastT = 0;

    if (!frameLocked) startRealtime();

    return stage;
  }


  // ── Fitting the stage to the real viewport ─────────────────────────────────
  //
  // All three stage pages are hand-authored at 1080x1920 — html, body and
  // #stage all declare it, and roughly a hundred absolute pixel values sit
  // underneath. That was fine while the only preset was 1080x1920, and wrong
  // for every other one: the "fast" preview preset opens a 720x1280 viewport,
  // so a layout built for 1080 wide was rendering 1.5x oversized and clipped.
  //
  // Rewriting a hundred values into relative units across three pages would be
  // a large, risky edit that changes every layout. Scaling the finished stage
  // is one transform and changes none of them. The design keeps its reference
  // size and the browser does the arithmetic.
  //
  // A DIFFERENT ASPECT is a genuinely different problem, and this does not
  // pretend to solve it: a 9:16 layout scaled into a 16:9 frame is correct in
  // proportion but sits between empty side margins, because nothing here knows
  // how a design should reflow. The margins are painted with the stage's own
  // background so it reads as a deliberate frame rather than as a broken page,
  // and a real widescreen layout is still design work per stage.
  var REFERENCE = { width: 1080, height: 1920 };

  function fitStage(el, reference) {
    if (!el) return null;
    var ref = reference || REFERENCE;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    // Contain, never cover: overflowing would crop content that the layout
    // validator has already confirmed sits inside the safe zone.
    var scale = Math.min(vw / ref.width, vh / ref.height);

    el.style.width = ref.width + "px";
    el.style.height = ref.height + "px";
    el.style.transformOrigin = "top left";
    el.style.transform =
      "translate(" + ((vw - ref.width * scale) / 2) + "px," +
      ((vh - ref.height * scale) / 2) + "px) scale(" + scale + ")";

    // The page itself must fill the viewport, or the stage background only
    // covers the scaled box and the rest of the frame renders white.
    document.documentElement.style.width = vw + "px";
    document.documentElement.style.height = vh + "px";
    document.body.style.width = vw + "px";
    document.body.style.height = vh + "px";
    document.body.style.overflow = "hidden";
    document.body.style.margin = "0";

    // Letterbox in black.
    //
    // Matching the stage's own background was tried first and does not work:
    // #stage is transparent, and the colour a viewer sees comes from a child
    // gradient, so sampling the root picked up the page's theme accent and
    // produced bright yellow bars that read as a broken page.
    //
    // Black is what every video player does for an aspect mismatch, so it reads
    // as deliberate letterboxing rather than as a fault. It is also honest:
    // scaling cannot invent a widescreen layout, and pretending otherwise by
    // tinting the bars would disguise that this still needs design work per
    // stage. The photo-story path remains the real answer for 16:9.
    document.body.style.background = "#000";
    document.documentElement.style.background = "#000";

    return scale;
  }

  global.StageCore = {
    init: init,
    fitStage: fitStage,
    REFERENCE: REFERENCE,
    makeRng: makeRng,
    parseWordTimings: parseWordTimings,
    buildTimedWords: buildTimedWords,
    buildPhraseChunks: buildPhraseChunks,
  };
})(window);
