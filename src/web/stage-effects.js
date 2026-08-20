/**
 * stage-effects.js — motion graphics drawn in the browser.
 *
 * This is the lane ffmpeg cannot reach. Filter graphs can grade, crop and blur;
 * they cannot lay out typography, animate a card on a spring, or anchor a
 * callout to a moving point. A full browser can do all of that, and since
 * Phase 2 made rendering frame-locked, it does so deterministically.
 *
 * The contract every handler obeys:
 *
 *   mount(el, params)                  build the DOM once
 *   frame(el, params, localT, progress) position it — a PURE function of time
 *
 * `localT` is seconds since the effect began; `progress` is 0..1 across its
 * duration with easing already applied. Handlers never do their own timing, so
 * they cannot drift out of step with the frame clock.
 */
(function (global) {
  'use strict';

  const handlers = {};

  function register(type, handler) {
    handlers[type] = handler;
  }

  function easeValue(progress, easing) {
    const t = Math.min(1, Math.max(0, progress));
    switch (easing) {
      case 'ease-in': return t * t;
      case 'ease-out': return 1 - (1 - t) * (1 - t);
      case 'ease-in-out': return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      default: return t;
    }
  }

  /**
   * A short in/out envelope: fades up over `edge` seconds, holds, fades down
   * over the last `edge`. Without this every graphic pops on and off, which is
   * the difference between "motion graphics" and "text appeared".
   */
  function envelope(localT, duration, edge) {
    const e = Math.min(edge === undefined ? 0.35 : edge, duration / 2);
    if (e <= 0) return 1;
    if (localT < e) return easeValue(localT / e, 'ease-out');
    if (localT > duration - e) return easeValue((duration - localT) / e, 'ease-out');
    return 1;
  }

  // ── Handlers ──────────────────────────────────────────────────────────────

  register('lower_third', {
    mount(el, p) {
      el.className = 'fx fx-lower-third fx-' + p.position;
      el.innerHTML =
        '<div class="fx-lt-bar"></div>' +
        '<div class="fx-lt-text">' +
        '<div class="fx-lt-title"></div>' +
        (p.subtitle ? '<div class="fx-lt-sub"></div>' : '') +
        '</div>';
      el.querySelector('.fx-lt-title').textContent = p.title;
      if (p.subtitle) el.querySelector('.fx-lt-sub').textContent = p.subtitle;
    },
    frame(el, p, localT, progress, duration) {
      const env = envelope(localT, duration);
      // Slide in from the left as it fades up — two cues beat one.
      const slide = (1 - env) * -60;
      el.style.opacity = env.toFixed(3);
      el.style.transform = 'translateX(' + slide.toFixed(2) + 'px)';
      // The accent bar wipes out ahead of the text.
      const bar = el.querySelector('.fx-lt-bar');
      if (bar) bar.style.transform = 'scaleY(' + easeValue(Math.min(1, localT / 0.3), 'ease-out').toFixed(3) + ')';
    },
  });

  register('callout', {
    mount(el, p) {
      el.className = 'fx fx-callout fx-callout-' + p.style;
      el.innerHTML = '<div class="fx-callout-shape"></div><div class="fx-callout-label"></div>';
      el.querySelector('.fx-callout-label').textContent = p.label;
    },
    frame(el, p, localT, progress, duration) {
      const env = envelope(localT, duration, 0.25);
      // x/y are normalised 0-1 so a callout survives a change of canvas size.
      el.style.left = (p.x * 100).toFixed(2) + '%';
      el.style.top = (p.y * 100).toFixed(2) + '%';
      el.style.opacity = env.toFixed(3);
      // Overshoot slightly on entry, then settle — reads as a deliberate point.
      const pop = 1 + 0.12 * Math.sin(Math.min(1, localT / 0.4) * Math.PI);
      el.style.transform = 'translate(-50%,-50%) scale(' + (env * pop).toFixed(3) + ')';
    },
  });

  register('counter', {
    mount(el, p) {
      el.className = 'fx fx-counter';
      el.innerHTML = '<span class="fx-counter-value"></span>';
    },
    frame(el, p, localT, progress, duration) {
      const env = envelope(localT, duration, 0.3);
      const value = p.from + (p.to - p.from) * progress;
      el.querySelector('.fx-counter-value').textContent =
        (p.prefix || '') + value.toFixed(p.decimals || 0) + (p.suffix || '');
      el.style.opacity = env.toFixed(3);
      // A small kick as the number lands.
      const settle = progress >= 1 ? 1 + 0.04 * Math.max(0, 1 - (localT - duration) * 4) : 1;
      el.style.transform = 'translate(-50%,-50%) scale(' + settle.toFixed(3) + ')';
    },
  });

  register('quote_card', {
    mount(el, p) {
      el.className = 'fx fx-quote';
      el.innerHTML =
        '<div class="fx-quote-mark">&ldquo;</div>' +
        '<div class="fx-quote-text"></div>' +
        (p.attribution ? '<div class="fx-quote-attr"></div>' : '');
      el.querySelector('.fx-quote-text').textContent = p.quote;
      if (p.attribution) el.querySelector('.fx-quote-attr').textContent = '— ' + p.attribution;
    },
    frame(el, p, localT, progress, duration) {
      const env = envelope(localT, duration, 0.45);
      el.style.opacity = env.toFixed(3);
      el.style.transform = 'translate(-50%,-50%) scale(' + (0.96 + 0.04 * env).toFixed(3) + ')';
    },
  });

  register('progress_bar', {
    mount(el, p) {
      el.className = 'fx fx-progress fx-progress-' + p.position;
      el.innerHTML = '<div class="fx-progress-fill"></div>';
      el.querySelector('.fx-progress-fill').style.background = p.color;
    },
    // Deliberately ignores its own duration: a progress bar tracks the whole
    // scene, which is what `sceneProgress` carries.
    frame(el, p, localT, progress, duration, sceneProgress) {
      el.style.opacity = '1';
      el.querySelector('.fx-progress-fill').style.width =
        (Math.min(1, sceneProgress || 0) * 100).toFixed(2) + '%';
    },
  });

  // ── Runtime ───────────────────────────────────────────────────────────────

  /**
   * Creates the effect layer for a scene. `effects` come straight from the
   * timeline, already validated by the registry, so a handler can trust its
   * params rather than defending against them.
   */
  function createLayer(container, effects) {
    const mounted = [];

    // Sort by z so stacking is deterministic rather than insertion-dependent.
    const ordered = (effects || []).slice().sort(function (a, b) {
      return (a.z || 0) - (b.z || 0);
    });

    for (const eff of ordered) {
      const handler = handlers[eff.type];
      // An unknown type here means the registry and this file disagree — loud
      // in the console rather than a silently missing graphic.
      if (!handler) { console.warn('[stage-effects] no handler for type: ' + eff.type); continue; }
      const el = document.createElement('div');
      el.style.position = 'absolute';
      el.style.zIndex = String(eff.z || 0);
      el.style.opacity = '0';
      el.style.pointerEvents = 'none';
      handler.mount(el, eff.params || {});
      container.appendChild(el);
      mounted.push({ eff: eff, el: el, handler: handler });
    }

    return {
      count: mounted.length,
      /** Draw every effect for absolute scene time t. Pure in t. */
      frame(t, sceneProgress) {
        for (const m of mounted) {
          const at = m.eff.at || 0;
          const duration = m.eff.duration || 0;
          const isProgressBar = m.eff.type === 'progress_bar';
          const active = isProgressBar || (t >= at && t <= at + duration);
          if (!active) { m.el.style.opacity = '0'; continue; }
          const localT = t - at;
          const raw = duration > 0 ? localT / duration : 1;
          const progress = easeValue(raw, m.eff.easing || 'ease-out');
          m.handler.frame(m.el, m.eff.params || {}, localT, progress, duration, sceneProgress);
        }
      },
    };
  }

  global.StageEffects = {
    register: register,
    createLayer: createLayer,
    easeValue: easeValue,
    envelope: envelope,
    handlerTypes: function () { return Object.keys(handlers).sort(); },
  };
})(window);
