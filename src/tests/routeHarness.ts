// Shared by the route-level tests: serve a router on an ephemeral port, seed
// drafts, and stub module exports (external APIs and ffmpeg) for one test.
import express, { type Router } from "express";
import type { AddressInfo } from "net";
import type { TestContext } from "node:test";
import { DraftsDB } from "../pipeline/db";
import { errorHandler } from "../server/middleware/errorHandler";

export async function serve(router: Router): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use(errorHandler);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function post(url: string, body: unknown = {}): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** Replaces a module export for the rest of this test. CommonJS call sites read it live. */
export function stub<M extends object, K extends keyof M>(t: TestContext, mod: M, key: K, value: M[K]): void {
  const real = mod[key];
  (mod as any)[key] = value;
  t.after(() => { (mod as any)[key] = real; });
}

export const SCRIPT = {
  framework: "explainer",
  meta: { totalSeconds: 10 },
  scenes: [
    { sceneId: 1, audio: { text: "Water boils at one hundred degrees at sea level." } },
    { sceneId: 2, audio: { text: "Higher up, it boils at a lower temperature." } },
  ],
};

/** A verified research pack, as far as the routes look at one. */
export const PACK = {
  topic: "Boiling point",
  claims: [
    { claimId: "c1", text: "Water boils at 100 °C at sea level.", support: "direct" },
    { claimId: "c2", text: "Water boils at a lower temperature at altitude.", support: "direct" },
  ],
  doNotClaim: [],
} as any;

/** Saves a one-variant draft and returns its id. */
export function seedDraft(dbx: DraftsDB, fields: Record<string, unknown> = {}): string {
  const id = `route-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  dbx.saveDraft({
    id,
    createdAt: new Date().toISOString(),
    topic: "Boiling point",
    variants: { v1: structuredClone(SCRIPT) as any },
    activeVariantId: "v1",
    researchPack: PACK,
    grounded: true,
    ...fields,
  } as any);
  return id;
}
