# Video Gen

AI-powered video generation pipeline. Give it a topic, a voice sample, and an output directory — it researches the topic, writes a script, clones your voice, generates narration audio, and renders a final MP4.

## Pipeline

```
Topic → Researcher → Orchestrator → Narrator → ElevenLabs TTS → VideoRenderer → final.mp4
```

1. **Researcher** — uses Claude to extract facts, statistics, and context from the topic
2. **Orchestrator** — classifies the content style and generates a scene-by-scene script
3. **Narrator** — converts each scene into SSML-optimised voiceover copy
4. **ElevenLabs** — clones your voice via Instant Voice Cloning, then synthesises audio per scene
5. **VideoRenderer** — renders each scene with ffmpeg (text overlay + zoom effect) and concatenates into one file

## Requirements

- Node.js 18+
- [ffmpeg](https://ffmpeg.org/download.html) installed and on `PATH` (or set `FFMPEG_PATH` in `.env`)
- Anthropic API key
- ElevenLabs API key

## Setup

```bash
npm install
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
| `--voice` | yes | — | Path to a local voice sample audio file |
| `--output` | yes | — | Directory to write audio, scenes, and final video |
| `--voice-name` | no | `my-voice` | Label for the cloned ElevenLabs voice |
| `--avatar` | no | none | Path to an image file displayed as the background avatar |
| `--width` | no | `1920` | Video width in pixels |
| `--height` | no | `1080` | Video height in pixels |
| `--fps` | no | `30` | Frames per second |
| `--bg-color` | no | `black` | Background colour (any ffmpeg colour string) |
| `--font-path` | no | system font | Absolute path to a `.ttf` font file |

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
    elevenlabs.ts      # voice cloning + TTS audio
    videoRenderer.ts   # ffmpeg scene rendering + concatenation
  pipeline/
    index.ts           # orchestrates the full end-to-end run
  index.ts             # CLI entry point
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Claude API key |
| `ELEVENLABS_API_KEY` | yes | ElevenLabs API key |
| `FFMPEG_PATH` | no | Absolute path to ffmpeg binary if not on `PATH` |
