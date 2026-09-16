# Adobe Creative Cloud Integration Plan — v2 (Revised)

This is the revised implementation plan for integrating Adobe Creative Cloud into the Video Gen pipeline. It addresses every critical finding from the [Architecture Review](file:///C:/Users/v-anurag.rai/.gemini/antigravity-ide/brain/18876e63-8229-48ab-a822-5db336f990c8/architecture_review.md).

## Summary

We are replacing the mock `render` step in the video pipeline with two real capabilities:

1. **Headless After Effects rendering** via `@nexrender/core` — transforms `.aep` templates into final `.mp4` files by injecting AI-generated text, audio, and images.
2. **AI asset generation** via **Adobe Firefly Services API** — generates backgrounds, overlays, and scene imagery from prompts derived by Gemini.

Both systems are failure-prone and expensive. This plan treats them accordingly.

> [!IMPORTANT]
> **Prerequisites before any code is written:**
> 1. After Effects must be installed on the render machine. The exact `aerender.exe` path must be confirmed.
> 2. An Adobe Developer Console project must be created with Firefly Services API enabled. `Client ID` and `Client Secret` must be obtained.
> 3. A base `.aep` template with named placeholder layers must be designed by the team and committed to the `assets/` directory alongside a `template-manifest.json`.

---

## Proposed Changes

Changes are organized into 5 phases. Each phase is independently deployable and testable. **No phase depends on the next being complete** — Phase 1 can ship alone and the mock can remain for environments without After Effects.

---

### Phase 0: Foundation (Safety & Observability)

These changes are **prerequisites** that must land before any Adobe integration code. They harden the existing pipeline against the new failure modes.

---

#### [NEW] `src/core/logger.ts` — Structured Logging

Replace all `console.log` / `console.error` usage across the project with a structured JSON logger.

**What it does:**
- Wraps `pino` to produce JSON log lines with `level`, `timestamp`, `jobId`, `step`, and `event` fields.
- Provides a `childLogger(jobId)` factory so each job gets a correlated logger.
- In development, uses `pino-pretty` for human-readable output.

**Why:** The architecture review identified that the current `console.log` calls (e.g., [queue.ts L192](file:///d:/Anurag%20Rai/Video%20Gen/src/pipeline/queue.ts#L192)) produce unstructured text. When an `aerender` process hangs at 3 AM, the on-call engineer needs to filter logs by `jobId` and `step` — not grep through wall-of-text output.

```
npm install pino pino-pretty
npm install -D @types/pino (not needed — pino ships its own types)
```

---

#### [NEW] `src/core/healthCheck.ts` — Startup Preflight

A module that runs **before `app.listen()`** in [server/index.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/server/index.ts).

**Checks performed:**
| Check | Action on Failure |
|-------|-------------------|
| `aerender.exe` exists at configured path | Log warning, set `RENDER_CAPABLE = false`. Jobs accepted but render step skipped (falls back to mock). |
| `ADOBE_CLIENT_ID` and `ADOBE_CLIENT_SECRET` env vars present | Log warning, set `FIREFLY_ENABLED = false`. Asset generation step skipped. |
| Disk free space on `outputBase` volume ≥ 10 GB | Log warning. If < 2 GB, **refuse to start** (hard fail). |
| `.aep` template file exists and is not locked | Log warning if missing. Hard fail if file is locked (indicates orphan AE process). |
| SQLite DB is writable | Hard fail if locked or corrupt. |

**Capability flags** (`RENDER_CAPABLE`, `FIREFLY_ENABLED`) are exported and checked by the pipeline at runtime, enabling **graceful degradation** instead of cryptic child-process spawn errors.

---

#### [MODIFY] [server/index.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/server/index.ts)

- Import and call `runPreflight()` before `app.listen()`.
- Import the structured logger and replace `console.log` on lines 98–100.
- Pass capability flags into `JobQueueManager` constructor.

---

#### [NEW] `src/core/processGuard.ts` — Orphan Process Cleanup

**What it does:**
- On `process.on('exit')`, `process.on('SIGTERM')`, and `process.on('SIGINT')`: scans for any running `aerender.exe` or `AfterFX.com` processes spawned by this Node process and kills them via `tree-kill`.
- Exposes a `killRenderProcess(pid: number)` function used by the render module on timeout/cancel.
- On Windows, uses `tasklist` + `taskkill /T /F` as `tree-kill`'s backend.

```
npm install tree-kill
npm install -D @types/tree-kill
```

**Why:** The review identified that orphaned `aerender` processes will lock `.aep` files and consume resources indefinitely after a Node.js crash or unclean shutdown.

---

#### [MODIFY] [.env.example](file:///d:/Anurag%20Rai/Video%20Gen/.env.example)

Add the following new environment variables:

```env
# Adobe Creative Cloud — After Effects rendering
# Path to aerender.exe (auto-detected if omitted)
# AE_RENDER_PATH=C:\Program Files\Adobe\Adobe After Effects 2026\Support Files\aerender.exe

# Path to the .aep template file
AE_TEMPLATE_PATH=./assets/templates/video_template.aep

# Maximum render time before killing the process (seconds, default: 1800 = 30 min)
AE_RENDER_TIMEOUT=1800

# Adobe Firefly Services — AI asset generation
ADOBE_CLIENT_ID=your_client_id_here
ADOBE_CLIENT_SECRET=your_client_secret_here

# Firefly spend controls
FIREFLY_MAX_CREDITS_PER_JOB=30
FIREFLY_MAX_CREDITS_PER_DAY=500

# Disk management
MIN_DISK_FREE_GB=10
OUTPUT_RETENTION_DAYS=7
```

---

### Phase 1: After Effects Rendering (Nexrender)

This phase replaces the mock render step with real After Effects rendering, wrapped in every safety mechanism identified by the review.

---

#### [NEW] `assets/templates/template-manifest.json` — Template Contract

A JSON schema that describes the `.aep` template's layer structure. This is the **single source of truth** for the code ↔ template interface.

```json
{
  "templateVersion": "1.0.0",
  "composition": "main_comp",
  "width": 1920,
  "height": 1080,
  "fps": 30,
  "layers": [
    { "name": "title_text",    "type": "text",  "required": true },
    { "name": "subtitle_text", "type": "text",  "required": false },
    { "name": "bg_image",      "type": "image", "required": true,  "dimensions": [1920, 1080] },
    { "name": "overlay_image", "type": "image", "required": false, "dimensions": [1920, 1080] },
    { "name": "narration_audio","type": "audio", "required": true,  "formats": ["wav", "mp3"] }
  ]
}
```

**Why the review demanded this:** The integration seam between "Firefly generates an image" and "Nexrender injects it into an AE layer" was completely hand-waved. This manifest defines the mapping explicitly. The code reads this manifest to build the Nexrender job config. If a designer renames a layer in AE but doesn't update the manifest, the contract test (Phase 4) catches it before deployment.

---

#### [NEW] `src/pipeline/render.ts` — Render Engine Module

The core rendering module. **This is the most safety-critical file in the integration.**

**Responsibilities:**

1. **AE Path Resolution:**
   - First checks `AE_RENDER_PATH` env var (explicit override).
   - Falls back to scanning the Windows registry (`HKLM\SOFTWARE\Adobe\After Effects`) for installed versions.
   - Falls back to glob-scanning `C:\Program Files\Adobe\Adobe After Effects *\Support Files\aerender.exe`.
   - If multiple versions found, uses the latest. Logs the resolved path at startup.
   - If none found, returns `null` (consumed by health check to set `RENDER_CAPABLE = false`).

2. **Job Configuration Builder:**
   - Reads `template-manifest.json` to discover expected layers.
   - Maps pipeline artifacts (audio file path, Firefly image paths, Gemini text) to Nexrender asset entries.
   - Validates that all `required: true` layers have a corresponding asset. Throws a descriptive error if not.

3. **Render Execution with Timeout:**
   - Calls `nexrender.render(job)`.
   - Wraps in `Promise.race` with a configurable timeout (default: `AE_RENDER_TIMEOUT` = 1800s).
   - On timeout: calls `processGuard.killRenderProcess(pid)` to kill the entire process tree.
   - On `AbortSignal` abort (user cancel): same — kills the process tree immediately.
   - On success: validates the output file exists and is > 0 bytes.

4. **Temp File Cleanup:**
   - Nexrender creates temp directories. After render (success or failure), clean up all temp files.
   - On failure, preserve the AE log file (`aerender` writes to a log) and attach its path to the job error for debugging.

```
npm install @nexrender/core
```

**Key design decision:** Nexrender is used as a **library** (`@nexrender/core`), not as a CLI or server. This gives us direct access to the child process PID for kill management, and avoids the complexity of running a separate nexrender server.

---

#### [MODIFY] [queue.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/pipeline/queue.ts)

**Changes to `runPipelineStub` (which will be renamed to `runPipeline`):**

- Import `renderWithAfterEffects` from `./render.ts`.
- Import capability flags from `../core/healthCheck.ts`.
- At the `render` step:
  - If `RENDER_CAPABLE === true`: call `renderWithAfterEffects(...)` with the job's `AbortSignal`.
  - If `RENDER_CAPABLE === false`: fall back to the existing mock (write a placeholder file + log a warning).
- Replace `console.log` calls with the structured logger.

**Changes to `cancelJob`:**
- After calling `token.abort.abort()`, **also** call `processGuard.killRenderProcess()` if a render PID is tracked. The current code only aborts the JS-level signal — it doesn't touch the OS process.

**Changes to `processQueue`:**
- Before starting a job, check disk free space. If below `MIN_DISK_FREE_GB`, skip the job and mark it as `failed` with error `"Insufficient disk space"` instead of letting the render crash halfway through.

---

### Phase 2: Firefly Asset Generation

This phase adds the AI image generation step, with full token management, retry logic, spend controls, and checkpointing.

---

#### [NEW] `src/core/firefly.ts` — Firefly Client with Token Manager

**Unlike** the existing [gemini.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/core/gemini.ts) and [elevenlabs.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/core/elevenlabs.ts) singleton pattern, this module implements proper OAuth2 lifecycle management.

**Token Manager:**
- Performs OAuth2 `client_credentials` grant to Adobe IMS (`https://ims-na1.adobelogin.com/ims/token/v3`).
- Caches the access token in memory with a TTL of `expires_in - 5 minutes` (buffer to prevent mid-request expiry).
- Coalesces concurrent refresh requests (if two jobs need a token at the same moment, only one HTTP call is made).
- On any Firefly API call returning 401, automatically retries once after forcing a token refresh.

**`generateImage(prompt, outputPath)` function:**
- Calls the Firefly Text-to-Image API.
- Downloads the result to `outputPath`.
- Validates the output file is a valid image (check magic bytes for PNG/JPEG).
- Returns `{ path: string, creditsCost: number }`.

**Retry & Rate Limit Handling:**
- On HTTP 429: retries up to 3 times with exponential backoff (1s → 2s → 4s). Reads `Retry-After` header if present.
- On HTTP 500/502/503: retries up to 2 times with 2s backoff.
- On HTTP 400 (bad prompt): does **not** retry. Marks the asset as failed with the error message from Adobe.

**Content Safety:**
- Firefly API has built-in content moderation. If it rejects a prompt, the error is surfaced to the job progress as `"Asset generation blocked: content policy violation"` — not swallowed silently.

```
npm install @adobe/firefly-services-common-apis @adobe/firefly-apis
```

---

#### [NEW] `src/pipeline/spendTracker.ts` — Firefly Credit Guardrails

**What it does:**
- Persists daily and per-job Firefly credit usage to a new SQLite table (`firefly_spend`).
- Exposes `canSpend(jobId, credits): boolean` — returns false if per-job cap (`FIREFLY_MAX_CREDITS_PER_JOB`) or daily cap (`FIREFLY_MAX_CREDITS_PER_DAY`) would be exceeded.
- Exposes `recordSpend(jobId, credits): void` — called after each successful Firefly API call.
- Daily counter resets at midnight UTC. Historical spend data is retained for auditing.

**Why:** The review identified that an accidental retry loop or bug could burn through the entire Firefly credit allocation in hours, with no visibility or kill switch.

---

#### [NEW] `src/pipeline/checkpoint.ts` — Step-Level Checkpointing

**What it does:**
- Each job's `outputDir` (`output/<job-id>/`) contains a `manifest.json` tracking completed steps and their artifacts.
- After each expensive step (Firefly image generation, audio synthesis), the manifest is updated.
- On job requeue (server crash recovery), the pipeline reads the manifest and **skips already-completed steps**.

**Manifest structure:**
```json
{
  "jobId": "abc-123",
  "steps": {
    "firefly_assets": {
      "status": "complete",
      "completedAt": "2026-08-09T18:30:00Z",
      "artifacts": [
        { "layer": "bg_image", "path": "assets/scene_01_bg.png", "creditsCost": 1 },
        { "layer": "overlay_image", "path": "assets/scene_01_overlay.png", "creditsCost": 1 }
      ]
    },
    "render": {
      "status": "pending"
    }
  }
}
```

**Why:** The review identified that without checkpointing, every requeued job regenerates ALL Firefly images from scratch — doubling API costs with no benefit.

---

#### [MODIFY] [queue.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/pipeline/queue.ts)

**New step in `runPipeline`:**
- Insert `generate_assets` step between `audio` and `render`.
- Read the Gemini-generated script to extract scene descriptions / visual prompts.
- For each scene, check the checkpoint manifest:
  - If already generated → skip (log `"Reusing cached asset"`).
  - If not → call `firefly.generateImage(prompt, outputPath)`.
  - Before each call → check `spendTracker.canSpend()`. If cap reached → fail the job with a clear error, not a silent skip.
- After all images are generated, update the checkpoint manifest.
- Pass the image paths into the Nexrender job config via the template manifest layer mapping.

**If `FIREFLY_ENABLED === false`:**
- Skip the `generate_assets` step entirely.
- The render step uses only the template's built-in placeholder assets. This is the **graceful degradation** path.

---

### Phase 3: Disk Management

---

#### [NEW] `src/pipeline/diskManager.ts` — Output Cleanup & Quota

**What it does:**
- `checkDiskSpace(path): Promise<number>` — returns free bytes on the volume. On Windows, uses `wmic logicaldisk` or `fsutil volume diskfree`.
- `evictOldOutputs(outputBase, retentionDays)` — deletes job output directories older than `OUTPUT_RETENTION_DAYS` (default: 7). Only deletes jobs in `completed` or `failed` status (checked against the DB).
- Called on server startup and on a recurring interval (every 6 hours via `setInterval`).

**Why:** The review identified that each AE render produces 500 MB–2 GB. Without eviction, the disk fills in days.

---

#### [MODIFY] [db.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/pipeline/db.ts)

**Schema migration — new table:**
```sql
CREATE TABLE IF NOT EXISTS firefly_spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  jobId TEXT NOT NULL,
  credits INTEGER NOT NULL,
  createdAt TEXT NOT NULL DEFAULT (datetime('now'))
);
```

**New columns on `jobs` table:**
```sql
ALTER TABLE jobs ADD COLUMN renderEngine TEXT DEFAULT 'mock';
ALTER TABLE jobs ADD COLUMN renderDurationMs INTEGER;
ALTER TABLE jobs ADD COLUMN templateVersion TEXT;
ALTER TABLE jobs ADD COLUMN fireflyCreditsUsed INTEGER DEFAULT 0;
```

**Migration strategy:**
- Use the existing [migrate.ts](file:///d:/Anurag%20Rai/Video%20Gen/src/pipeline/migrate.ts) module.
- `ALTER TABLE ... ADD COLUMN` is safe for SQLite — it doesn't lock or rewrite the table.
- New columns have defaults, so existing rows are unaffected.
- **Rollback:** New columns are additive and ignored by old code. Rolling back the Node.js code (without rolling back the schema) is safe. No destructive migration.

---

### Phase 4: Testing & Verification

---

#### [NEW] `src/tests/templateContract.test.ts` — Template Contract Tests

**What it tests (runs WITHOUT After Effects):**
- `template-manifest.json` is valid JSON and conforms to the expected schema.
- Every `required: true` layer in the manifest has a corresponding builder function in `render.ts`.
- The Nexrender job config builder produces valid JSON matching @nexrender/core's expected schema.
- Image dimensions specified in the manifest are consistent with the AE composition size.
- Audio formats specified are in the supported list.

**Why:** The review asked "How are you testing this without After Effects installed on CI?" — this is the answer. Contract tests validate the **interface** between code and template without needing AE.

---

#### [NEW] `src/tests/firefly.test.ts` — Firefly Client Unit Tests

**What it tests:**
- Token refresh is called when token is expired.
- Concurrent token requests are coalesced (only one HTTP call).
- 429 responses trigger exponential backoff (mock timers).
- 401 responses trigger one automatic refresh + retry.
- Spend cap enforcement (canSpend returns false at limit).
- Content policy violation errors are surfaced correctly.

**Mocking strategy:** All HTTP calls are mocked via `node:test`'s `mock.method` on the `fetch` global. No real Adobe API calls in tests.

---

#### [NEW] `src/tests/render.test.ts` — Render Module Unit Tests

**What it tests:**
- AE path resolution logic (mock the filesystem/registry).
- Timeout behavior: mock `nexrender.render()` to never resolve → verify `tree-kill` is called after timeout.
- Cancel behavior: fire `AbortSignal` mid-render → verify process is killed.
- Output validation: mock a 0-byte output file → verify the job is marked as failed, not completed.

---

#### [NEW] `src/tests/checkpoint.test.ts` — Checkpoint Idempotency Tests

**What it tests:**
- A fresh job creates a manifest with all steps `"pending"`.
- After Firefly completes, manifest is updated and persisted to disk.
- A requeued job reads the manifest and skips completed Firefly steps (verify `generateImage` is NOT called).
- A corrupt/missing manifest causes the job to start from scratch (not crash).

---

### Automated Test Commands

```bash
# Run all unit/contract tests (no AE required, no API keys required)
npm test

# Run only the template contract tests
node -r ts-node/register --test src/tests/templateContract.test.ts

# Run only the Firefly client tests
node -r ts-node/register --test src/tests/firefly.test.ts
```

### Manual / Integration Verification

1. **Firefly standalone test:** Set `ADOBE_CLIENT_ID` and `ADOBE_CLIENT_SECRET`, run a scratch script that calls `generateImage("a sunset over mountains", "./test_output.png")`, verify the image exists and is valid.
2. **Render standalone test:** With AE installed, run a scratch script that feeds a simple `.aep` template + one audio file + one image into `renderWithAfterEffects()`. Verify `final.mp4` is produced.
3. **Full pipeline E2E:** Trigger a job via the API, monitor structured logs, verify:
   - Firefly images are generated and cached in `output/<id>/assets/`.
   - `manifest.json` is written after asset generation.
   - AE render starts, progress events appear in logs.
   - Final `.mp4` is produced and accessible via `/output/<id>/final.mp4`.
4. **Cancel mid-render test:** Start a job, wait for the `render` step to begin, call `DELETE /api/jobs/:id`. Verify `aerender.exe` process is killed within 5 seconds and no orphan processes remain.
5. **Crash recovery test:** Start a job, kill the Node.js process mid-render (`Ctrl+C`). Restart the server. Verify the requeued job resumes from the checkpoint (Firefly images are not re-generated).

---

## File Summary

| File | Status | Purpose |
|------|--------|---------|
| `src/core/logger.ts` | NEW | Structured JSON logging via pino |
| `src/core/healthCheck.ts` | NEW | Startup preflight + capability flags |
| `src/core/processGuard.ts` | NEW | Orphan AE process cleanup + kill |
| `src/core/firefly.ts` | NEW | Firefly OAuth2 client + image generation |
| `src/pipeline/render.ts` | NEW | Nexrender wrapper with timeout/kill |
| `src/pipeline/spendTracker.ts` | NEW | Firefly credit caps (per-job + daily) |
| `src/pipeline/checkpoint.ts` | NEW | Step-level idempotent checkpointing |
| `src/pipeline/diskManager.ts` | NEW | Disk space checks + output eviction |
| `assets/templates/template-manifest.json` | NEW | AE template layer contract |
| `src/tests/templateContract.test.ts` | NEW | Contract tests (no AE needed) |
| `src/tests/firefly.test.ts` | NEW | Firefly client unit tests |
| `src/tests/render.test.ts` | NEW | Render module unit tests |
| `src/tests/checkpoint.test.ts` | NEW | Checkpoint idempotency tests |
| `src/pipeline/queue.ts` | MODIFY | Real pipeline steps, capability flags, structured logging |
| `src/pipeline/db.ts` | MODIFY | New tables + columns for spend tracking and render metadata |
| `src/server/index.ts` | MODIFY | Preflight call, logger, capability flags |
| `.env.example` | MODIFY | New Adobe CC env vars |

---

## New Dependencies

```bash
npm install pino tree-kill @nexrender/core @adobe/firefly-services-common-apis @adobe/firefly-apis
npm install -D pino-pretty
```

---

## Deployment & Rollback Strategy

**Deployment is phased and each phase is independently reversible:**

1. **Phase 0 (Foundation)** ships first. It only adds logging, health checks, and process guards. Zero behavioral change to existing jobs. **Rollback:** revert the commit; existing behavior is unchanged.

2. **Phase 1 (Nexrender)** is gated behind `RENDER_CAPABLE`. If AE is not installed or the env var is not set, the system **automatically falls back to mock**. **Rollback:** unset `AE_RENDER_PATH` or uninstall AE. No code revert needed.

3. **Phase 2 (Firefly)** is gated behind `FIREFLY_ENABLED`. If credentials are missing, the step is skipped. **Rollback:** remove `ADOBE_CLIENT_ID` from `.env`. No code revert needed.

4. **DB schema changes** are additive only (`ADD COLUMN`, `CREATE TABLE`). Old code ignores new columns. **Rollback:** no action needed — new columns sit inert.

> [!TIP]
> Every new capability is behind an **environment-variable-driven feature flag**. This means you can deploy the full codebase to any environment and control which features are active purely through configuration.
