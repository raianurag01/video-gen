import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "net";
import { requireAuth } from "../server/middleware/auth";

/** The real auth middleware in front of a stand-in paid route, with no API_SECRET. */
async function withServer(fn: (base: string, host: string) => Promise<void>): Promise<void> {
  delete process.env.API_SECRET;
  const app = express();
  app.use(express.json());
  app.use("/api", requireAuth);
  app.post("/api/timeline/:draftId/critique", (_req, res) => { res.json({ spent: true }); });
  app.get("/api/drafts", (_req, res) => { res.json([]); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as AddressInfo;
  try { await fn(`http://127.0.0.1:${port}/api`, `127.0.0.1:${port}`); }
  finally { server.close(); }
}

const form = (origin?: string, extra: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", ...(origin ? { Origin: origin } : {}), ...extra },
  body: "a=1",
});

test("without API_SECRET, a cross-origin form POST is refused", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/timeline/d1/critique`, form("https://evil.example"));
    assert.equal(res.status, 403);
    assert.equal((await fetch(`${base}/timeline/d1/critique`, form("null"))).status, 403);
    assert.equal((await fetch(`${base}/timeline/d1/critique`, form(undefined, { "Sec-Fetch-Site": "cross-site" }))).status, 403);
  });
});

test("without API_SECRET, a same-origin POST passes", async () => {
  await withServer(async (base, host) => {
    const res = await fetch(`${base}/timeline/d1/critique`, form(`http://${host}`));
    assert.equal(res.status, 200);
  });
});

test("a request with no Origin (curl, MCP) and a cross-origin GET still pass", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/timeline/d1/critique`, form())).status, 200);
    assert.equal((await fetch(`${base}/drafts`, { headers: { Origin: "https://evil.example" } })).status, 200);
  });
});
