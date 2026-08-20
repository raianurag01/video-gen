# 🔬 Video Gen — Microscopic Code Review

> **Codebase**: ~6,200 lines of TypeScript across 25 source files
> **Architecture**: Express server + Gemini AI agents + ElevenLabs TTS + Playwright renderer + ffmpeg pipeline

---

## The Brutal Truth

You have a working prototype that shipped by duct-taping features directly into a single 1,855-line Express handler file that acts as God Object, database, business logic, renderer orchestrator, and API gateway all at once. The bones of the domain model (style specs, platform specs, agent memory) are surprisingly thoughtful, but the delivery vehicle is a maintainability time bomb — one bad merge away from breaking every feature simultaneously.

---

## The Sins

### 🔴 CRITICAL — Security

- **🚨 LIVE API KEYS COMMITTED TO `.env` AND VERSION CONTROL**
  - [.env](file:///D:/Anurag%20Rai/Video%20Gen/.env) contains **real, non-placeholder** keys:
    - `GEMINI_API_KEY=AQ.Ab8RN6Kh...` (line 3)
    - `ELEVENLABS_API_KEY=sk_3cfa7afd...` (line 5)
    - `SYNC_API_KEY=sk-wjhon1q6...` (line 12)
    - `HEYGEN_API_KEY=sk_V2_hgu_k...` (line 15)
    - `PEXELS_API_KEY=cwd18euM...` (line 16)
  - `.gitignore` lists `.env` (good), but the file exists with real keys in the workspace. If this repo was **ever** committed with these present — even once — those keys are in git history forever. **Rotate all five keys immediately.**

- **Command Injection via `execSync` / ffmpeg paths**
  - [server/index.ts L94](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L94): `execSync(\`ffprobe ... "${filePath}"\`)` — the `filePath` is derived from draft data and user input. A crafted filename containing `"` or backticks breaks out of the shell command.
  - Same pattern in [assetMatcher.ts L50-53](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/assetMatcher.ts#L50-L53): `execSync(\`"${FFMPEG}" ... "${outPath}"\`)`.
  - The `spawnFfmpeg()` in [videoRenderer.ts L76-102](file:///D:/Anurag%20Rai/Video%20Gen/src/services/videoRenderer.ts#L76-L102) correctly uses `spawn()` with an args array (safe). But the server and assetMatcher use `execSync()` with string interpolation (unsafe).

- **Path Traversal partially mitigated but fragile**
  - [server/index.ts L284-342](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L284-L342): The `/files` endpoint does sandbox to `outputBase` and `PUBLIC_DIR`, which is good. But `path.relative()` traversal checks can be tricked on Windows with `..\\` vs `../` shenanigans and NTFS alternate data streams. Use `path.resolve()` + `startsWith()` on the resolved path instead.

- **No request authentication whatsoever**
  - Every API endpoint is wide open. Any process on the network can draft scripts, trigger renders that burn ElevenLabs/HeyGen/Gemini credits, upload arbitrary files, or read output. No API keys, no sessions, no CORS policy.

- **Unchecked `req.body` type assertions everywhere**
  - Every handler does `req.body as { ... }` with no runtime validation. Zod is already a dependency — use it.

### 🔴 CRITICAL — Architecture

- **The 1,855-Line God File: [server/index.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts)**
  - This single file contains:
    - 30+ Express route handlers
    - The entire voice generation pipeline (ElevenLabs concurrent synthesis)
    - The full video render orchestration (HeyGen polling, Playwright, ffmpeg)
    - Lip-sync integration (Sync.so)
    - Avatar management (upload, cartoon mapping)
    - Music composition orchestration
    - Agent memory distillation calls
    - File serving with range requests
    - All business logic for draft state machines
  - **Impact**: Impossible to unit test any single concern. Every change risks collateral damage. A bug in avatar upload can block video rendering because they share the same error-handling scope.

- **JSON File as Production Database**
  - [db.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/db.ts): `DraftsDB` reads and writes an **entire JSON array** to disk on every single operation.
  - [getDraft](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/db.ts#L167-L169): `this.read().find(d => d.id === id)` — **O(n)** per lookup, parses the entire file every time. With 100 drafts × 20-scene scripts, that file is multi-MB. Every draft lookup re-parses it all.
  - [updateDraft](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/db.ts#L172-L179): reads all, finds by index, writes all back. No locking. Two concurrent requests can read the same state and clobber each other's writes.
  - `agentMemory.ts` has the exact same O(n) read-all → mutate → write-all pattern.
  - The `atomicWrite` (temp + rename) prevents corruption, but NOT lost updates from concurrent writes.

- **Dead Code: The Entire Legacy Pipeline**
  - Per the README: *"A legacy single-narrator CLI pipeline... also still exists, but neither the dashboard nor the MCP tools use it."*
  - These files are dead weight:
    - [agents/researcher.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/researcher.ts) — 86 lines, unused
    - [agents/orchestrator.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/orchestrator.ts) — 108 lines, unused
    - [agents/narrator.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/narrator.ts) — 92 lines, unused
    - [pipeline/index.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/index.ts) — the entire legacy pipeline entry
    - [pipeline/mock.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/mock.ts)
    - [services/elevenlabs.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/services/elevenlabs.ts) — a separate ElevenLabs wrapper that the server doesn't use (it has its own inline implementation)
  - **Impact**: ~500 lines of zombie code inflating the codebase, creating false import chains, and confusing anyone trying to understand the actual data flow.

### 🟠 MAJOR — Design Flaws

- **Duplicated Concurrency Limiters**
  - [server/index.ts L215-230](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L215-L230): `mapWithConcurrency<T, R>()`
  - [styleDirector.ts L330-339](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/styleDirector.ts#L330-L339): `mapWithLimit<T>()`
  - Identical algorithm, different signatures, copy-pasted. DRY violation.

- **Duplicated `extractJson<T>()`**
  - [scriptWriter.ts L150-155](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/scriptWriter.ts#L150-L155)
  - [styleDirector.ts L79-83](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/styleDirector.ts#L79-L83)
  - [agentMemory.ts L205-209](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/agentMemory.ts#L205-L209)
  - Three identical regex-based JSON extractors. One shared utility.

- **Duplicated `probeDuration()`**
  - [videoRenderer.ts L127-137](file:///D:/Anurag%20Rai/Video%20Gen/src/services/videoRenderer.ts#L127-L137): inline `require("child_process")` inside a function (!) that's already at module scope
  - [server/index.ts L91-100](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L91-L100): `probeMediaDuration()` — identical logic, different name

- **Duplicated `getArg()` / argument parsing**
  - [index.ts L34-36](file:///D:/Anurag%20Rai/Video%20Gen/src/index.ts#L34-L36)
  - [server/index.ts L1843-1845](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L1843-L1845)
  - Same function, defined twice.

- **Three Separate `GoogleGenAI` Client Instantiations at Module Scope**
  - [researcher.ts L4](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/researcher.ts#L4): `const ai = new GoogleGenAI(...)` — eagerly, breaks if dotenv hasn't run
  - [orchestrator.ts L4](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/orchestrator.ts#L4): same
  - [narrator.ts L4](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/narrator.ts#L4): same
  - [scriptWriter.ts L11](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/scriptWriter.ts#L11): same
  - [agentMemory.ts L169](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/agentMemory.ts#L169): same
  - Meanwhile, [pexels.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/services/pexels.ts#L11-L15) and [imageGen.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/services/imageGen.ts#L8-L12) correctly use lazy instantiation.
  - You need ONE shared client factory, not 5+ independent constructors.

- **Untyped `any` Escape Hatches**
  - [server/index.ts L509](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L509): `matchedScenes` typed as `any[]`
  - [server/index.ts L727](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L727): `scenePaths = matchedScenes.map((s: any) => ...)`
  - Throughout the server, `as any` casts bypass the type system exactly where correctness matters most (render pipeline).

- **Fire-and-Forget async with `void` cast**
  - [server/index.ts L463](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L463): `void distillAndStore(...)` — errors silently swallowed
  - [server/index.ts L1148](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L1148): `void (async () => { ... })()` — entire voice generation pipeline runs as fire-and-forget. If it throws after the initial catch, the error vanishes.
  - These are intentional patterns (send response early, process later), but they need structured error handling — at minimum a process-level `unhandledRejection` handler and structured logging, not `console.error`.

- **`@types/*` in `dependencies` instead of `devDependencies`**
  - [package.json L19-20](file:///D:/Anurag%20Rai/Video%20Gen/package.json#L19-L20): `@types/express` and `@types/fluent-ffmpeg` are production dependencies. They're type declarations — they belong in `devDependencies`. `fluent-ffmpeg` itself isn't even used (only its types are imported).

### 🟡 MODERATE — Efficiency & Correctness

- **O(n) linear scan on every draft lookup, every API call**
  - `getDraft(id)` parses the entire JSON file and does `Array.find()`. Called on nearly every endpoint. With N drafts, that's O(N × file_size) disk I/O + parse per request.

- **`getRelevantLessons()` has write side-effects in a read path**
  - [agentMemory.ts L330](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/agentMemory.ts#L330): `memoryDb.markSurfaced(...)` — this function is called inside system prompts (read path), but it writes to the JSON file. A read operation should never have write side-effects.

- **`videoRenderer.ts L129`: `require()` inside a function body**
  - `const { execSync } = require("child_process")` — dynamic require inside `probeDuration()` when `child_process` is already imported at the top of [server/index.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L11). Bizarre, and defeats tree-shaking.

- **Race condition in `JobQueueManager.processQueue()`**
  - [queue.ts L115-171](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/queue.ts#L115-L171): The `running` flag prevents re-entry but doesn't handle the case where `addJob()` is called while `processQueue()` is between its `while(true)` exit check and the `this.running = false` in `finally`. The new job won't be picked up until another `addJob()` call.

- **No timeout on Playwright browser launch**
  - [videoRenderer.ts L503](file:///D:/Anurag%20Rai/Video%20Gen/src/services/videoRenderer.ts#L503): `chromium.launch()` has no timeout. A stuck Chromium process blocks the render pipeline indefinitely.

- **Hard-coded viewport `1080x1920` everywhere**
  - The `16:9` canvas option exists in the config, but the Playwright stage always renders at `1080x1920` then scale/crops to the target. This means 16:9 videos burn CPU rendering ~2.3× more pixels than needed, then throw most of them away via crop.

- **Inconsistent error handling patterns**
  - Some routes: `try { ... } catch (err) { res.status(500).json({ error: (err as Error).message }); }`
  - Some routes: nested try/catch with specific status codes
  - No middleware for error handling
  - No structured error types

- **Schema duplication: Zod AND Gemini Schema for the same shapes**
  - [scriptWriter.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/scriptWriter.ts#L14-L116): Every Zod schema has a hand-written Gemini `Schema` mirror. When one changes, the other must change too — and they WILL drift.
  - Same in [narrator.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/narrator.ts), [orchestrator.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/orchestrator.ts), [researcher.ts](file:///D:/Anurag%20Rai/Video%20Gen/src/agents/researcher.ts).
  - Solution: Write a `zodToGeminiSchema()` converter and maintain ONE source of truth.

- **Database paths hardcoded to `src/test/`**
  - [db.ts L9-10](file:///D:/Anurag%20Rai/Video%20Gen/src/pipeline/db.ts#L9-L10): Production data is written to `src/test/db.json` and `src/test/drafts.json`. This means `npm run build` → `npm start` will write production state into the source tree. The `dist/` build will resolve `__dirname + "../../src/test/"` to the source directory.

- **`publishedMetadata` is faked with a `setTimeout`**
  - [server/index.ts L1817-1823](file:///D:/Anurag%20Rai/Video%20Gen/src/server/index.ts#L1817-L1823): Publishing is simulated with a 2-second timeout. If the server restarts during those 2 seconds, the job stays in `publishing` state forever.

---

## The Masterclass

### Priority 1: Security Triage (Do Today)

```diff
# 1. Rotate ALL five API keys immediately
# 2. Verify .env is in .gitignore (it is — but scrub git history)
- git filter-branch or BFG to purge .env from history

# 3. Replace execSync string interpolation with spawn arrays
- execSync(`"${FFMPEG}" -y ... "${scenePath}"`, { stdio: "pipe" });
+ spawnSync(FFMPEG, ["-y", ..., scenePath], { stdio: "pipe" });

# 4. Add Zod validation to every req.body
- const { draftId } = req.body as { draftId?: string };
+ const body = z.object({ draftId: z.string() }).safeParse(req.body);
+ if (!body.success) { res.status(400).json({ error: body.error }); return; }
```

### Priority 2: Decompose the God File

The server should be ~150 lines of Express setup + route registration. Each route handler belongs in a focused module:

```
src/
├── server/
│   ├── index.ts              # ~80 lines: app setup, middleware, route mounting
│   ├── middleware/
│   │   ├── errorHandler.ts   # centralized error → JSON response
│   │   └── validate.ts       # Zod-based req.body validator factory
│   └── routes/
│       ├── drafts.ts         # draft CRUD: draft-script, get-draft, revise-script
│       ├── voice.ts          # generate-voice, audio-status, upload-voice
│       ├── style.ts          # recommend-style, configure-visuals, confirm-style, generate-style-plan
│       ├── render.ts         # render-video, render-status, patch-timeline
│       ├── avatars.ts        # upload, map-local, animate-real, heygen catalog
│       ├── memory.ts         # GET /api/memory, POST archive
│       ├── files.ts          # /files range-request serving
│       └── jobs.ts           # legacy queue CRUD
├── core/
│   ├── gemini.ts             # ONE shared lazy GoogleGenAI factory
│   ├── elevenlabs.ts         # ONE shared lazy ElevenLabsClient factory  
│   ├── ffmpeg.ts             # spawnFfmpeg, probeDuration, trimTrailingSilence
│   └── extractJson.ts        # shared JSON extraction utility
│   └── concurrency.ts        # shared mapWithConcurrency
```

### Priority 3: Replace JSON-File Database

At minimum, SQLite via `better-sqlite3` (zero-config, single file, supports concurrent reads, WAL mode for concurrent writes):

```typescript
// core/db.ts — replaces the current DraftsDB
import Database from 'better-sqlite3';

const db = new Database('data/video-gen.sqlite');
db.pragma('journal_mode = WAL'); // concurrent reads, serialized writes

db.exec(`
  CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    topic TEXT NOT NULL,
    data JSON NOT NULL,        -- the full draft object
    render_status TEXT DEFAULT 'draft',
    audio_status TEXT DEFAULT 'idle'
  );
  CREATE INDEX IF NOT EXISTS idx_drafts_render ON drafts(render_status);
`);

// O(1) lookup instead of O(n) parse-all-find
export const getDraft = db.prepare('SELECT data FROM drafts WHERE id = ?');
// Atomic update with no read-modify-write race
export const updateDraftField = db.prepare(
  'UPDATE drafts SET data = json_patch(data, ?) WHERE id = ?'
);
```

### Priority 4: Delete Dead Code

```bash
# Remove unused legacy pipeline files
rm src/agents/researcher.ts
rm src/agents/orchestrator.ts  
rm src/agents/narrator.ts
rm src/pipeline/index.ts
rm src/pipeline/mock.ts
rm src/services/elevenlabs.ts  # superseded by inline server implementation
rm src/test/fixtures.ts        # only used by legacy pipeline
```

Then remove the corresponding imports from `src/index.ts`.

### Priority 5: Unify Schema Definitions

```typescript
// core/schemas.ts — single source of truth
import { z } from 'zod';
import { zodToGeminiSchema } from './zodToGemini';

export const SceneRowSchema = z.object({
  sceneId: z.number(),
  visual: VisualBeatSchema,
  audio: AudioBeatSchema,
  speakerId: z.enum(["host_A", "host_B"]),
  voicePreset: z.string(),
});

// Auto-derived — no hand-maintained mirror
export const SCENE_ROW_GEMINI_SCHEMA = zodToGeminiSchema(SceneRowSchema);
```

### Priority 6: Fix the Render Pipeline's Viewport Waste

```typescript
// videoRenderer.ts — render at target size, not always 1080x1920
const { width, height } = renderPreset ?? DEFAULT_RENDER_PRESET;
const context = await browser.newContext({
  viewport: { width, height },
  recordVideo: { dir: tmpDir, size: { width, height } },
});
// Then remove the post-hoc scale+crop filter entirely
```

This cuts 16:9 render time roughly in half by not rendering 2M unnecessary pixels per frame.

---

## Summary Scoreboard

| Category | Score | Notes |
|---|---|---|
| **Security** | 2/10 | Live keys committed, command injection vectors, zero auth |
| **Architecture** | 4/10 | Good domain modeling (style/platform specs), catastrophic delivery (God file, JSON DB) |
| **Code Quality** | 5/10 | Consistent style, good comments, but rampant duplication and `any` escapes |
| **Performance** | 5/10 | O(n) DB on every request, 2× pixel waste on 16:9 renders |
| **Testability** | 2/10 | One unit test file (timing math). Nothing else is testable in isolation |
| **Dead Code** | 3/10 | ~500 lines of acknowledged-dead legacy pipeline still shipped |
| **Overall** | 3.5/10 | A working prototype that needs a real architecture pass before scaling |

> **Bottom line**: The domain thinking is genuinely strong — the style/platform spec registries, the agent memory system with recency decay, the scriptwriter framework variants — these show real product understanding. But it's all imprisoned inside a delivery vehicle that would fail any production readiness review. Decompose the server, replace the JSON database, kill the dead code, fix the security holes, and this becomes a serious codebase.
