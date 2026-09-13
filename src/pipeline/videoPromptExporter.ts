import fs from "fs";
import path from "path";
import type { DualScript } from "../agents/videoScriptWriter";
import type { AudioProducerResult } from "./audioProducer";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface PromptExportResult {
  /** Path to the JSON file with all video prompts */
  jsonPath: string;
  /** Path to the standalone HTML prompt viewer */
  htmlPath: string;
}

// ── JSON export ───────────────────────────────────────────────────────────────

function buildJsonExport(script: DualScript, audio: AudioProducerResult) {
  return {
    topic: script.topic,
    generatedAt: new Date().toISOString(),
    totalDurationSeconds: script.totalDurationSeconds,
    scenes: script.scenes.map((scene) => {
      const seg = audio.segments.find((s) => s.sceneId === scene.sceneId);
      return {
        sceneId: scene.sceneId,
        narration: scene.narration,
        audioStart: seg?.startSeconds ?? (scene.sceneId - 1) * 10,
        audioEnd: seg?.endSeconds ?? scene.sceneId * 10,
        durationSeconds: seg?.durationSeconds ?? 10,
        videoPrompt: scene.videoPrompt,
        style: scene.style,
        platforms: ["Kling", "Runway Gen-3", "Luma Dream Machine"],
      };
    }),
  };
}

// ── HTML export ───────────────────────────────────────────────────────────────

function buildHtmlExport(script: DualScript, audio: AudioProducerResult, audioRelPath: string): string {
  const scenes = script.scenes.map((scene) => {
    const seg = audio.segments.find((s) => s.sceneId === scene.sceneId);
    const start = seg?.startSeconds?.toFixed(1) ?? ((scene.sceneId - 1) * 10).toFixed(1);
    const end = seg?.endSeconds?.toFixed(1) ?? (scene.sceneId * 10).toFixed(1);
    const dur = seg?.durationSeconds?.toFixed(1) ?? "10.0";

    const escapedPrompt = scene.videoPrompt.replace(/`/g, "\\`").replace(/\\/g, "\\\\");

    return `
    <div class="scene-card" id="scene-${scene.sceneId}">
      <div class="scene-header">
        <div class="scene-title">
          <span class="scene-badge">Scene ${scene.sceneId}</span>
          <span class="scene-style">${scene.style}</span>
        </div>
        <div class="scene-timing">
          <span class="timing-pill">⏱ ${start}s – ${end}s</span>
          <span class="timing-pill">🕐 ${dur}s</span>
        </div>
      </div>
      <div class="scene-body">
        <div class="narration-block">
          <div class="block-label">🎙 Narration</div>
          <p class="narration-text">${scene.narration}</p>
        </div>
        <div class="prompt-block">
          <div class="block-label-row">
            <div class="block-label">🎬 Video Prompt</div>
            <div class="platform-tags">
              <span class="platform-tag kling">Kling</span>
              <span class="platform-tag runway">Runway</span>
              <span class="platform-tag luma">Luma</span>
            </div>
          </div>
          <p class="prompt-text" id="prompt-text-${scene.sceneId}">${scene.videoPrompt}</p>
          <button class="copy-btn" onclick="copyPrompt(${scene.sceneId}, \`${escapedPrompt}\`)">
            <span class="copy-icon">📋</span> Copy Prompt
          </button>
        </div>
      </div>
    </div>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Video Prompts — ${script.topic}</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap');

  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  :root {
    --bg: #0a0a0f;
    --surface: #13131a;
    --surface2: #1c1c27;
    --border: #2a2a3d;
    --accent: #7c6bff;
    --accent2: #b06bff;
    --green: #22c55e;
    --text: #e8e8f0;
    --muted: #7a7a95;
    --kling: #ff6b35;
    --runway: #00c9a7;
    --luma: #6baeff;
  }

  body {
    font-family: 'Inter', sans-serif;
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    padding: 2rem 1rem;
  }

  .container { max-width: 860px; margin: 0 auto; }

  /* ── Header ── */
  .page-header {
    text-align: center;
    margin-bottom: 3rem;
  }
  .topic-tag {
    display: inline-block;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    color: #fff;
    font-size: 0.7rem;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    padding: 0.3rem 0.9rem;
    border-radius: 100px;
    margin-bottom: 1rem;
  }
  h1 {
    font-size: clamp(1.6rem, 4vw, 2.4rem);
    font-weight: 700;
    line-height: 1.2;
    margin-bottom: 0.5rem;
  }
  .subtitle {
    color: var(--muted);
    font-size: 0.95rem;
  }

  /* ── Audio player ── */
  .audio-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 1.5rem;
    margin-bottom: 2rem;
    display: flex;
    align-items: center;
    gap: 1.2rem;
  }
  .audio-icon { font-size: 2rem; }
  .audio-info { flex: 1; }
  .audio-title { font-weight: 600; margin-bottom: 0.25rem; }
  .audio-meta { font-size: 0.8rem; color: var(--muted); }
  audio {
    width: 100%;
    margin-top: 0.8rem;
    accent-color: var(--accent);
  }
  audio::-webkit-media-controls-panel { background: var(--surface2); }

  /* ── Download bar ── */
  .download-bar {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    margin-bottom: 2.5rem;
  }
  .dl-btn {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text);
    padding: 0.55rem 1rem;
    border-radius: 8px;
    font-size: 0.82rem;
    font-weight: 500;
    cursor: pointer;
    transition: border-color 0.2s, background 0.2s;
    text-decoration: none;
  }
  .dl-btn:hover { border-color: var(--accent); background: var(--surface2); }

  /* ── Scenes heading ── */
  .scenes-heading {
    font-size: 1rem;
    font-weight: 600;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin-bottom: 1.2rem;
  }

  /* ── Scene card ── */
  .scene-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    margin-bottom: 1.25rem;
    overflow: hidden;
    transition: border-color 0.2s;
  }
  .scene-card:hover { border-color: var(--accent); }

  .scene-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
  }
  .scene-title { display: flex; align-items: center; gap: 0.6rem; }
  .scene-badge {
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    color: #fff;
    font-size: 0.75rem;
    font-weight: 700;
    padding: 0.25rem 0.65rem;
    border-radius: 6px;
  }
  .scene-style {
    font-size: 0.75rem;
    color: var(--muted);
    text-transform: capitalize;
  }
  .scene-timing { display: flex; gap: 0.5rem; }
  .timing-pill {
    font-size: 0.72rem;
    color: var(--muted);
    background: var(--bg);
    border: 1px solid var(--border);
    padding: 0.2rem 0.55rem;
    border-radius: 100px;
  }

  .scene-body { padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem; }

  .block-label { font-size: 0.75rem; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 0.4rem; }
  .block-label-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem; }

  .narration-text { font-size: 0.92rem; line-height: 1.6; color: var(--text); }

  .prompt-block { background: var(--surface2); border: 1px solid var(--border); border-radius: 10px; padding: 1rem; }
  .prompt-text { font-size: 0.85rem; line-height: 1.65; color: #c8c8e0; font-style: italic; margin-bottom: 0.85rem; }

  .platform-tags { display: flex; gap: 0.4rem; }
  .platform-tag {
    font-size: 0.65rem;
    font-weight: 700;
    padding: 0.15rem 0.5rem;
    border-radius: 4px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .platform-tag.kling  { background: rgba(255,107,53,0.15); color: var(--kling); }
  .platform-tag.runway { background: rgba(0,201,167,0.15); color: var(--runway); }
  .platform-tag.luma   { background: rgba(107,174,255,0.15); color: var(--luma); }

  .copy-btn {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    color: #fff;
    border: none;
    padding: 0.5rem 1rem;
    border-radius: 8px;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.2s, transform 0.1s;
  }
  .copy-btn:hover { opacity: 0.9; }
  .copy-btn:active { transform: scale(0.97); }
  .copy-btn.copied { background: var(--green); }

  /* ── Toast ── */
  .toast {
    position: fixed;
    bottom: 2rem;
    right: 2rem;
    background: var(--green);
    color: #fff;
    padding: 0.6rem 1.2rem;
    border-radius: 10px;
    font-size: 0.85rem;
    font-weight: 600;
    opacity: 0;
    transform: translateY(10px);
    transition: opacity 0.3s, transform 0.3s;
    pointer-events: none;
    z-index: 999;
  }
  .toast.show { opacity: 1; transform: translateY(0); }
</style>
</head>
<body>
<div class="container">

  <header class="page-header">
    <div class="topic-tag">YouTube Shorts · 60s</div>
    <h1>${script.topic}</h1>
    <p class="subtitle">6 scenes × 10s &nbsp;·&nbsp; Solo narrator &nbsp;·&nbsp; 9:16 vertical</p>
  </header>

  <!-- Audio Player -->
  <div class="audio-card">
    <div class="audio-icon">🎙</div>
    <div class="audio-info">
      <div class="audio-title">Full Narration</div>
      <div class="audio-meta">ElevenLabs · Solo VO · ${audio.totalDurationSeconds.toFixed(1)}s</div>
      <audio controls src="${audioRelPath}"></audio>
    </div>
  </div>

  <!-- Download bar -->
  <div class="download-bar">
    <a class="dl-btn" href="${audioRelPath}" download="narration.mp3">⬇ Download Audio (MP3)</a>
    <button class="dl-btn" onclick="downloadJson()">⬇ Download Prompts (JSON)</button>
  </div>

  <div class="scenes-heading">📽 Video Prompts — 6 Scenes</div>

  ${scenes}

</div>

<div class="toast" id="toast">✓ Copied to clipboard!</div>

<script>
  function copyPrompt(sceneId, text) {
    navigator.clipboard.writeText(text).then(() => {
      const btn = document.querySelector('#scene-' + sceneId + ' .copy-btn');
      if (btn) {
        btn.classList.add('copied');
        btn.innerHTML = '<span>✅</span> Copied!';
        setTimeout(() => {
          btn.classList.remove('copied');
          btn.innerHTML = '<span class="copy-icon">📋</span> Copy Prompt';
        }, 2000);
      }
      const toast = document.getElementById('toast');
      toast.classList.add('show');
      setTimeout(() => toast.classList.remove('show'), 2500);
    });
  }

  function downloadJson() {
    const data = ${JSON.stringify(buildJsonExport(script, audio), null, 2)
      .replace(/<\/script>/g, "<\\/script>")};
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'video_prompts.json';
    a.click();
  }
</script>
</body>
</html>`;
}

// ── Exporter ──────────────────────────────────────────────────────────────────

export class VideoPromptExporter {
  /**
   * Exports the dual script as:
   *  1. A JSON file with all prompts + timing metadata
   *  2. A standalone HTML viewer with copy buttons and an embedded audio player
   */
  export(
    script: DualScript,
    audio: AudioProducerResult,
    outputDir: string
  ): PromptExportResult {
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    // JSON export
    const jsonData = buildJsonExport(script, audio);
    const jsonPath = path.join(outputDir, "video_prompts.json");
    fs.writeFileSync(jsonPath, JSON.stringify(jsonData, null, 2), "utf-8");

    // HTML export — audio path relative to the HTML file
    const audioRelPath = path.relative(outputDir, audio.audioPath).replace(/\\/g, "/");
    const html = buildHtmlExport(script, audio, audioRelPath);
    const htmlPath = path.join(outputDir, "video_prompts.html");
    fs.writeFileSync(htmlPath, html, "utf-8");

    return { jsonPath, htmlPath };
  }
}

// re-export so the pipeline can use it
export { buildJsonExport };
