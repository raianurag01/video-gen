import fs from "fs";
import os from "os";
import path from "path";

/**
 * Preloaded by `npm test` (see package.json) into every test process.
 *
 * Without it, any test that touched the ledger wrote into data/app.db: a test
 * run added real rows to the spend history, and those rows count against the
 * daily cap. Each process gets its own throwaway database unless a test
 * chooses one itself.
 */
if (!process.env.VIDEO_GEN_DB) {
  process.env.VIDEO_GEN_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vg-test-")), "app.db");
}
