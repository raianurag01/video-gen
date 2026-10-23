import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DraftsDB } from "../pipeline/db";
import { db } from "../core/sqlite";
import { budgetGuard, spend } from "../core/budgetGuard";
import { createVoiceRoutes } from "../server/routes/voice";
import * as elevenlabs from "../core/elevenlabs";
import * as audioMaster from "../services/audioMaster";
import * as narrationPolish from "../services/narrationPolish";
import * as transcribe from "../services/transcribe";
import { createMediaRoutes } from "../server/routes/media";
import { MediaStore } from "../pipeline/mediaStore";
import { serve, post, stub, seedDraft, SCRIPT } from "./routeHarness";

const ledgerRows = (draftId: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM financial_ledger WHERE draftId = ?").get(draftId) as { n: number }).n;

test("one voice job per draft", async (t) => {
  const prevKey = process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY = "test-key";
  t.after(() => { if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY; else process.env.ELEVENLABS_API_KEY = prevKey; });

  let ttsCalls = 0;
  stub(t, elevenlabs, "getElevenLabsClient", (() => ({
    textToSpeech: {
      convertWithTimestamps: async () => {
        ttsCalls++;
        await new Promise((r) => setTimeout(r, 30));
        return { audioBase64: Buffer.from("not really audio").toString("base64"), alignment: null };
      },
    },
  })) as any);
  stub(t, audioMaster, "trimTrailingSilence", (async () => {}) as any);
  stub(t, narrationPolish, "polishNarrationClip", (async () => {}) as any);

  const dbx = new DraftsDB();
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-voice-"));
  t.after(() => fs.rmSync(outputBase, { recursive: true, force: true }));
  const served = await serve(createVoiceRoutes({ draftsDb: dbx, outputBase, voicePath: "", mock: false }));
  t.after(served.close);

  // 40 s: inside the default pacing target, so the length rule lets it be voiced.
  const id = seedDraft(dbx, { variants: { v1: { ...structuredClone(SCRIPT), meta: { ...SCRIPT.meta, totalSeconds: 40 } } } });
  const body = { draftId: id, variantId: "v1", voiceId: "stock-voice" };
  const statuses = (await Promise.all([
    post(`${served.url}/jobs/generate-voice`, body),
    post(`${served.url}/jobs/generate-voice`, body),
  ])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [202, 409]);

  for (let i = 0; i < 200 && dbx.getDraft(id)?.audioStatus === "generating"; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  // One job's worth: one TTS call and one ledger row per scene, not two.
  const scenes = dbx.getDraft(id)!.variants.v1.scenes.length;
  assert.equal(ttsCalls, scenes);
  assert.equal(ledgerRows(id), scenes);
});

test("spend() reserves its estimate until the call books", async () => {
  const id = `reserve-${Date.now()}`;
  const cap = budgetGuard.evaluateBudget(id, 0).maxDraftSpendUsd;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  // The first call is in flight with most of the cap reserved; the second must
  // see that reservation, not the empty ledger.
  const first = spend("test.first", id, cap * 0.8, () => held, () => []);
  await assert.rejects(spend("test.second", id, cap * 0.5, async () => {}, () => []), /BUDGET_CAP_EXCEEDED/);
  release();
  await first;
  assert.equal(budgetGuard.evaluateBudget(id, cap * 0.5).canProceed, true, "reservation not released");
});

test("one transcription per media asset", async (t) => {
  let calls = 0;
  let finish!: () => void;
  const held = new Promise<void>((r) => { finish = r; });
  stub(t, transcribe, "transcribeMedia", (async () => { calls++; await held; return { words: [] }; }) as any);

  const id = `media-${Date.now()}`;
  new MediaStore().save({
    id, createdAt: new Date().toISOString(), originalName: "talk.mp4", srcPath: "talk.mp4", status: "ready",
    error: null, info: null, proxyPath: null, thumbnailPaths: [], sceneChanges: [], transcript: null,
  });
  const served = await serve(createMediaRoutes());
  t.after(served.close);

  const statuses = (await Promise.all([
    post(`${served.url}/${id}/transcribe`),
    post(`${served.url}/${id}/transcribe`),
  ])).map((r) => r.status).sort();
  finish();
  assert.deepEqual(statuses, [202, 409]);
  assert.equal(calls, 1);
});
