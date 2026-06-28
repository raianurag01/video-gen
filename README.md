# Video Gen

AI-powered video generation pipeline. Give it a topic, a voice sample, and an output directory — it researches the topic, writes a script, clones your voice, generates narration audio, and renders a final 1080×1920 MP4.

## Pipeline

```
Topic → Researcher → Orchestrator → Narrator → ElevenLabs TTS → VideoRenderer → final.mp4
```

1. **Researcher** — uses Claude to extract facts, statistics, and context from the topic
2. **Orchestrator** — classifies the content style ("Minimalist Tech Review", "High-Energy Shorts Style", or "Documentary Essay") and generates a scene-by-scene script
3. **Narrator** — converts each scene into SSML-optimised voiceover copy with pace and emphasis metadata
4. **ElevenLabs** — clones your voice via Instant Voice Cloning, then synthesises per-scene audio with word-level timestamps
5. **VideoRenderer** — launches a headless Playwright browser at 1080×1920, renders the HTML scene with live subtitle highlighting synced to word timestamps, records the screen, then muxes the recording with the ElevenLabs audio track via ffmpeg

## Requirements

- Node.js 18+
- [ffmpeg](https://ffmpeg.org/download.html) installed and on `PATH` (or set `FFMPEG_PATH` in `.env`)
- Anthropic API key
- ElevenLabs API key

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env
# fill in ANTHROPIC_API_KEY and ELEVENLABS_API_KEY in .env
```

## Usage

```bash
npm run dev -- \
  --topic "The rise of open-source AI" \
  --voice ./samples/my-voice.mp3 \
  --output ./output
```

With an avatar image:

```bash
npm run dev -- \
  --topic "The rise of open-source AI" \
  --voice ./samples/my-voice.mp3 \
  --output ./output \
  --avatar ./assets/avatar.png
```

### All flags

| Flag | Required | Default | Description |
|---|---|---|---|
| `--topic` | yes | — | Topic to research and generate a video about |
| `--voice` | yes | — | Path to a local voice sample audio file (MP3/WAV, 5–30s) |
| `--output` | yes | — | Directory to write audio, scenes, and final video |
| `--voice-name` | no | `my-voice` | Label for the cloned ElevenLabs voice |
| `--avatar` | no | none | Path to an image displayed full-bleed behind the subtitles |

### Output structure

```
output/
  audio/
    scene_1.mp3
    scene_2.mp3
    ...
  scenes/
    scene_1.mp4
    scene_2.mp4
    ...
  final.mp4
```

## Scripts

```bash
npm run dev    # run via ts-node (development)
npm run build  # compile to dist/
npm start      # run compiled output
```

## Project structure

```
src/
  agents/
    researcher.ts      # topic research via Claude
    orchestrator.ts    # style classification + script generation
    narrator.ts        # scene-to-SSML narration
  services/
    elevenlabs.ts      # voice cloning + TTS audio with word timestamps
    videoRenderer.ts   # Playwright canvas capture + ffmpeg mux
  pipeline/
    index.ts           # orchestrates the full end-to-end run
  web/
    index.html         # rendered scene UI (subtitles, avatar, highlighting)
    style.css          # 1080×1920 typography and layout
  index.ts             # CLI entry point
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Claude API key |
| `ELEVENLABS_API_KEY` | yes | ElevenLabs API key |
| `FFMPEG_PATH` | no | Absolute path to ffmpeg binary if not on `PATH` |
