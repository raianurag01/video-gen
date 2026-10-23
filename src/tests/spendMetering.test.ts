import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { DraftsDB } from "../pipeline/db";
import { createRenderRoutes } from "../server/routes/render";
import { financialLedger } from "../core/financialLedger";
import * as elevenlabs from "../core/elevenlabs";
import * as audioMaster from "../services/audioMaster";
import * as narrationPolish from "../services/narrationPolish";
import * as xai from "../services/xai";
import { transcribeMedia } from "../services/transcribe";
import * as groundingCheck from "../pipeline/groundingCheck";
import { serve, post, stub, seedDraft, SCRIPT } from "./routeHarness";

const fakeTts = () => ({
  textToSpeech: { convertWithTimestamps: async () => ({ audioBase64: Buffer.from("mp3").toString("base64") }) },
}) as any;

test("a patch-timeline TTS call adds exactly one ledger row", async (t) => {
  stub(t, elevenlabs, "getElevenLabsClient", fakeTts);
  stub(t, audioMaster, "trimTrailingSilence", async () => {});
  stub(t, narrationPolish, "polishNarrationClip", async () => ({}) as any);
  stub(t, groundingCheck, "checkScriptsAgainstPack", async () => ({ ok: true, unsupported: [] }));
  const dbx = new DraftsDB();
  const id = seedDraft(dbx);
  const patched = structuredClone(SCRIPT);
  patched.scenes[1].audio.text = "At altitude, water boils below one hundred degrees.";
  const outputBase = fs.mkdtempSync(path.join(os.tmpdir(), "vg-meter-"));
  const app = await serve(createRenderRoutes({
    draftsDb: dbx, outputBase, mock: true,
    styleDirector: {} as any, assetMatcher: {} as any,
    scriptwriter: { interpretTimelinePatch: async () => ({ targetSceneId: 2, updatedScript: patched }) } as any,
  }));
  t.after(app.close);

  await post(`${app.url}/jobs/patch-timeline`, { draftId: id, chatCommand: "say it plainer" });

  const rows = financialLedger.getTransactionsByDraft(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "elevenlabs");
  assert.equal(rows[0].unitsUsed, patched.scenes[1].audio.text.length);
});

test("a transcription adds exactly one ledger row", async (t) => {
  stub(t, xai, "transcribeWithXai", async () => ({ words: [], text: "" }) as any);
  const draftId = `transcribe-${Date.now()}`;
  await transcribeMedia(path.join(os.tmpdir(), "missing.mp3"), { workDir: os.tmpdir(), provider: "xai", draftId });

  const rows = financialLedger.getTransactionsByDraft(draftId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "xai");
  assert.equal(rows[0].modelOrAction, "stt");
});
