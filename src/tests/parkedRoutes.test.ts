import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "net";
import { DraftsDB } from "../pipeline/db";
import { mountParkedRoutes } from "../server/parkedRoutes";

async function statusOf(flag: string | undefined, route: string): Promise<number> {
  if (flag === undefined) delete process.env.ENABLE_PARKED_FEATURES;
  else process.env.ENABLE_PARKED_FEATURES = flag;
  const app = express();
  mountParkedRoutes(app, { draftsDb: new DraftsDB(), outputBase: "./output" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const { port } = server.address() as AddressInfo;
    return (await fetch(`http://127.0.0.1:${port}${route}`)).status;
  } finally {
    server.close();
    delete process.env.ENABLE_PARKED_FEATURES;
  }
}

test("parked avatar routes are unmounted unless ENABLE_PARKED_FEATURES=1", async () => {
  assert.equal(await statusOf(undefined, "/api/avatars/local-cartoons"), 404);
  assert.equal(await statusOf("0", "/api/avatars/local-cartoons"), 404);
  assert.notEqual(await statusOf("1", "/api/avatars/local-cartoons"), 404);
});
