import test from "node:test";
import assert from "node:assert/strict";
import { Bodies, isValidDraftId, draftIdParam } from "../server/schemas";
import { rateLimitWrites } from "../server/middleware/rateLimit";

function fakeRes() {
  const out = { status: 200, headers: {} as Record<string, string> };
  const res = {
    status(code: number) { out.status = code; return res; },
    json() { return res; },
    setHeader(k: string, v: string) { out.headers[k] = v; },
  };
  return { res, out };
}

test("draft ids cannot climb out of the output folder", () => {
  for (const bad of ["../x", "..", "a/b", "a\\b", "", " x", "x".repeat(129), "C:x"]) {
    assert.equal(isValidDraftId(bad), false, bad);
  }
  for (const good of ["3f2b6c1e-9a7d-4e3b-8f21-0c5d2a1b7e90", "draft_1", "A"]) {
    assert.equal(isValidDraftId(good), true, good);
  }
  const { res, out } = fakeRes();
  let called = false;
  draftIdParam({} as never, res as never, () => { called = true; }, "../../etc");
  assert.equal(called, false);
  assert.equal(out.status, 400);
});

test("bodies the dashboard sends today still pass, with unknown keys kept", () => {
  const r = Bodies.renderVideo.parse({
    draftId: "abc-123", size: "9:16", preset: "hq", music: true, musicBrief: "", musicGainDb: -6, extra: 1,
  });
  assert.equal((r as Record<string, unknown>).extra, 1);
  assert.ok(Bodies.draftScript.safeParse({ researchText: "x", styleType: "whiteboard" }).success);
  assert.ok(Bodies.research.safeParse({}).success, "handlers own the required-field messages");
});

test("bodies with wrong types or out-of-range values are refused", () => {
  assert.equal(Bodies.renderVideo.safeParse({ draftId: "a", musicGainDb: 80 }).success, false);
  assert.equal(Bodies.renderVideo.safeParse({ draftId: "../a" }).success, false);
  assert.equal(Bodies.renderVideo.safeParse({ music: "yes" }).success, false);
  assert.equal(Bodies.reframe.safeParse({ sampleIntervalSeconds: 0.01 }).success, false);
  assert.equal(Bodies.removeRanges.safeParse({ ranges: [{ start: -1, end: 2 }] }).success, false);
  assert.equal(Bodies.registerPricing.safeParse({ provider: "x", modelOrAction: "y", unitType: "z", pricePerUnitUsd: -1 }).success, false);
});

test("write requests are rate limited; reads are not", () => {
  const limiter = rateLimitWrites({ perMinute: 2 });
  const run = (method: string) => {
    const { res, out } = fakeRes();
    let passed = false;
    limiter({ method, ip: "1.2.3.4" } as never, res as never, () => { passed = true; });
    return { passed, out };
  };
  assert.equal(run("POST").passed, true);
  assert.equal(run("POST").passed, true);
  const third = run("POST");
  assert.equal(third.passed, false);
  assert.equal(third.out.status, 429);
  assert.ok(third.out.headers["Retry-After"]);
  assert.equal(run("GET").passed, true);
});
