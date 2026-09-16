import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

// Set BEFORE importing anything that opens the shared database.
process.env.VIDEO_GEN_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vg-phasea-")), "app.db");

/* eslint-disable @typescript-eslint/no-var-requires */
const { assertSafeBinding, tokenMatches, requireAuth } =
  require("../server/middleware/auth") as typeof import("../server/middleware/auth");
const { DraftsDB } = require("../pipeline/db") as typeof import("../pipeline/db");
const { runUnderRenderLimit, drainRenders } =
  require("../core/renderConcurrency") as typeof import("../core/renderConcurrency");
/* eslint-enable @typescript-eslint/no-var-requires */

function runAuth(req: { hostname?: string; headers?: Record<string, string> }): number {
  let status = 200;
  const res = {
    status(code: number) { status = code; return this; },
    json() { return this; },
  };
  requireAuth({ headers: {}, ...req } as never, res as never, () => { status = 200; });
  return status;
}

test("refuses a network binding without a secret", () => {
  assert.throws(() => assertSafeBinding("0.0.0.0", undefined), /API_SECRET/);
  assert.doesNotThrow(() => assertSafeBinding("127.0.0.1", undefined));
  assert.doesNotThrow(() => assertSafeBinding("0.0.0.0", "s3cret"));
});

test("token comparison", () => {
  assert.equal(tokenMatches("s3cret", "s3cret"), true);
  assert.equal(tokenMatches("s3cre", "s3cret"), false);
  assert.equal(tokenMatches(undefined, "s3cret"), false);
});

test("without a secret, only loopback Host headers get through", () => {
  delete process.env.API_SECRET;
  assert.equal(runAuth({ hostname: "localhost" }), 200);
  assert.equal(runAuth({ hostname: "evil.example" }), 403);
});

test("with a secret, bearer or cookie is required", () => {
  process.env.API_SECRET = "s3cret";
  try {
    assert.equal(runAuth({ hostname: "localhost" }), 401);
    assert.equal(runAuth({ headers: { authorization: "Bearer s3cret" } }), 200);
    assert.equal(runAuth({ headers: { cookie: "a=1; vg_token=s3cret" } }), 200);
    assert.equal(runAuth({ headers: { authorization: "Bearer dev" } }), 401);
  } finally {
    delete process.env.API_SECRET;
  }
});

test("startup marks interrupted renders and voice jobs failed", () => {
  const dbx = new DraftsDB();
  const id = `phasea-${Date.now()}`;
  dbx.saveDraft({ id, createdAt: new Date().toISOString(), topic: "t", variants: [] } as never);
  dbx.updateDraft(id, { renderStatus: "rendering", audioStatus: "generating" });

  const changed = dbx.failInterruptedWork();
  assert.deepEqual(changed, { renders: 1, audio: 1 });
  const d = dbx.getDraft(id)!;
  assert.equal(d.renderStatus, "failed");
  assert.equal(d.renderError, "Interrupted by server restart");
  assert.equal(d.audioStatus, "failed");
});

test("drain waits for running renders and refuses new ones", async () => {
  let release!: () => void;
  const running = runUnderRenderLimit("a", () => new Promise<void>((r) => { release = r; }));
  const drained = drainRenders(5000);
  await assert.rejects(runUnderRenderLimit("b", async () => undefined), /shutting down/);
  release();
  await running;
  assert.equal(await drained, true);
});
