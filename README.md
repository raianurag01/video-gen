# Video Gen

AI short-form (1080×1920) video generator. Upload research (or paste text), and it drafts
dual-host scripts, clones/uses a voice, synthesises per-scene narration with word-level
timestamps, and renders a final MP4 — all from a web dashboard.

> **Product direction →** [`docs/STRATEGY.md`](docs/STRATEGY.md) — positioning, phases,
> go/no-go thresholds, and the breadth freeze.

## Pipeline

```
Research (PDF/DOCX/text) → Researcher (verified ResearchPack, Gemini) → Scriptwriter (3 dual-host variants, Gemini)
  → per-scene ElevenLabs TTS (+ word timestamps)
  → Playwright HTML stage recording → ffmpeg mux → final_render.mp4
```

1. **Researcher** (`agents/researcher/`) — runs a plan → act → verify → critique → repair lifecycle
   over the uploaded research text, producing a verified `ResearchPack`: a primary angle + retention
   hook, a role-tagged narrative spine (hook/context/tension/insight/proof/turn/cta beats), claims
   grounded against the source text (anti-hallucination check), and platform-fit constraints. Failed
   verification blocks the pipeline rather than passing through ungrounded content.
2. **Scriptwriter** (`agents/scriptWriter.ts`) — Gemini generates three framework variants
   (Parveen Kumar / Kallaway / AniThing) as a dual-host (host_A / host_B) conversational AV matrix,
   built from the verified ResearchPack above (angle, spine, claims, guardrails), not just raw text.
3. **ElevenLabs** — clones an uploaded voice (or uses a stock/per-host voice) and synthesises
   one audio file per scene with character-level alignment.
4. **AssetMatcher** (`agents/assetMatcher.ts`) — maps each scene to a local B-roll asset or a
   generated placeholder.
5. **VideoRenderer** (`services/videoRenderer.ts`) — renders each scene in a headless Chromium
   stage (`web/index.html`) with karaoke subtitles synced to the word timestamps, records it,
   muxes the ElevenLabs audio (+ optional BGM), then concatenates the scene chunks.
6. **Sync.so** (optional) — lip-syncs an uploaded host photo to the voiceover.

### Video styles

The dashboard is a guided flow (Script → Voice → Style → Setup → Render). At the Style step an agent
(`agents/styleDirector.ts`) recommends one of four styles; you confirm or override:

| Style | Renders via | Needs |
|---|---|---|
| **presenter** | HeyGen (external) — a ready-made avatar speaks the whole script | `HEYGEN_API_KEY` (+ avatar/voice id) |
| **whiteboard** | in-house `web/whiteboard.html` — icons + text drawn on a whiteboard | — |
| **typography** | in-house `web/typography.html` — kinetic animated text | — |
| **stock_footage** | in-house `web/index.html` + real Pexels clips behind subtitles | `PEXELS_API_KEY` |

Three styles render through the local Playwright→ffmpeg pipeline; only `presenter` calls an external
service. The chosen style is stored on the draft (`visualConfig.styleType`) and `render-video`
dispatches on it.

### MCP server

`ts-node src/index.ts --mcp` starts an MCP (stdio) server that exposes the style-engine flow as agent
tools — `video_gen_create_draft`, `video_gen_generate_voice`, `video_gen_recommend_style`,
`video_gen_configure_style`, `video_gen_render`, plus `*_status` pollers — so an agent can drive the
same pipeline a human does. It is a thin client over the running Video Gen server, so start the server
first (`npm run dev`); override its address with `VIDEO_GEN_SERVER_URL`.

## Requirements

- Node.js 18+
- [ffmpeg](https://ffmpeg.org/download.html) + ffprobe on `PATH` (or set `FFMPEG_PATH` in `.env`)
- Gemini API key, ElevenLabs API key; Sync.so key only for avatar lip-sync

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env   # fill in GEMINI_API_KEY and ELEVENLABS_API_KEY
```

## Usage

```bash
npm run dev            # starts the Express server + dashboard
# open http://localhost:3000/dashboard.html
```

The server listens on `127.0.0.1` only, because it spends money on paid APIs.
To reach it from another device, set `HOST=0.0.0.0` and `API_SECRET` in `.env`
(it refuses to start on the network without a secret), then open
`http://<this-machine>:3000/login?token=<API_SECRET>` once on that device.

Mock mode (no live API calls; uses tone audio and placeholder assets):

```bash
npx ts-node src/server/index.ts --mock
```

## Output structure

```
output/<draftId>/
  voiceover.mp3                # full concatenated voiceover
  voiceover_scenes/
    scene_0_<sceneId>.mp3      # per-scene audio the renderer reads
    scene_0_<sceneId>.timestamps.json
  scenes/
    scene_<sceneId>.mp4        # per-scene rendered chunks
  final_render.mp4
```

## Scripts

```bash
npm run dev     # ts-node src/server/index.ts (dashboard)
npm run build   # tsc -> dist/, then copies src/web -> dist/web
npm start       # node dist/index.js
npm test        # unit tests (needs ffmpeg, no browser; uses a throwaway database)
npm run test:render  # golden render checks — real ffmpeg, asserts on the output file
npm run video-probe -- --provider pixverse --seconds 5   # one real clip (costs ~$0.20)
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | yes | Gemini key for research/script/narration |
| `ELEVENLABS_API_KEY` | yes | Voice cloning + TTS |
| `ELEVENLABS_VOICE_A` / `ELEVENLABS_VOICE_B` | no | Per-host voice ids for dual-narrator routing |
| `ELEVENLABS_VOICE_ID` | no | Fallback voice when a draft has none |
| `HEYGEN_API_KEY` | for presenter | HeyGen presenter style |
| `HEYGEN_AVATAR_ID` / `HEYGEN_VOICE_ID` | no | Default HeyGen avatar/voice when none picked |
| `PEXELS_API_KEY` | for stock_footage | Pexels stock clips |
| `SYNC_API_KEY` | no | Sync.so photo lip-sync button |
| `HOST_A_NAME` / `HOST_B_NAME` | no | Host display names in generated scripts |
| `FFMPEG_PATH` | no | Absolute path to ffmpeg if not on `PATH` |
| `VIDEO_GEN_DB` | no | SQLite file location (default `data/app.db`) |
| `HOST` | no | Listen address (default `127.0.0.1`) |
| `API_SECRET` | off-machine | Required when `HOST` is not loopback; Bearer token or `/login` cookie |
| `FINANCIAL_MAX_DRAFT_COST_INR` / `_USD` | no | Per-draft spend cap, checked before every paid call (default $1.50) |
| `FINANCIAL_MAX_TOPIC_RUN_COST_INR` / `_USD` | no | Cap for one topic-pipeline run (default $8) |
| `FINANCIAL_MAX_DAILY_COST_INR` / `_USD` | no | Daily cap across everything (default $20) |
| `VIDEO_PROVIDER` | no | AI clip backend for the topic pipeline: `xai` (default) or `pixverse` |
| `PIXVERSE_API_KEY` | for pixverse | PixVerse platform key; `PIXVERSE_MODEL` (default `v6`), `PIXVERSE_QUALITY` (default `720p`) |
| `JSON_BODY_LIMIT` / `RATE_LIMIT_PER_MIN` | no | Request size (default `2mb`) and write requests per client per minute (default 120) |
| `USD_TO_INR_RATE` | no | FX rate for INR display (default 86.5 — set it, the default goes stale) |

Design notes and research material live in [`docs/`](docs/).
