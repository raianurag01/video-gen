import { describe, it, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { loadManifest, validateAssets } from "../pipeline/render";

describe("Template Contract Tests", () => {
  const MANIFEST_PATH = path.resolve("assets/templates/template-manifest.json");

  it("template-manifest.json exists and is valid JSON", () => {
    assert.ok(fs.existsSync(MANIFEST_PATH), "manifest file must exist");
    const raw = fs.readFileSync(MANIFEST_PATH, "utf8");
    const manifest = JSON.parse(raw);
    assert.ok(manifest.templateVersion, "must have templateVersion");
    assert.ok(manifest.composition, "must have composition");
    assert.ok(Array.isArray(manifest.layers), "must have layers array");
  });

  it("manifest has required fields on every layer", () => {
    const manifest = loadManifest();
    for (const layer of manifest.layers) {
      assert.ok(layer.name, `layer must have a name`);
      assert.ok(["text", "image", "audio"].includes(layer.type), `layer "${layer.name}" has invalid type "${layer.type}"`);
      assert.ok(typeof layer.required === "boolean", `layer "${layer.name}" must have boolean required`);
    }
  });

  it("validateAssets returns errors for missing required layers", () => {
    const manifest = loadManifest();
    const errors = validateAssets(manifest, {}); // empty assets
    const requiredLayers = manifest.layers.filter((l: any) => l.required);
    assert.ok(errors.length >= requiredLayers.length, `expected at least ${requiredLayers.length} errors, got ${errors.length}`);
  });

  it("validateAssets returns no errors when all required layers are provided", () => {
    const manifest = loadManifest();
    const assets: Record<string, string> = {};
    for (const layer of manifest.layers) {
      if (layer.required) {
        if (layer.type === "text") {
          assets[layer.name] = "Test text value";
        } else {
          // Create a temp file for non-text assets
          const tmpDir = path.resolve("output/.test-tmp");
          if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
          const tmpFile = path.join(tmpDir, `${layer.name}.tmp`);
          fs.writeFileSync(tmpFile, "test content");
          assets[layer.name] = tmpFile;
        }
      }
    }
    const errors = validateAssets(manifest, assets);
    assert.deepStrictEqual(errors, [], `unexpected errors: ${errors.join(", ")}`);

    // Cleanup
    try { fs.rmSync(path.resolve("output/.test-tmp"), { recursive: true, force: true }); } catch {}
  });

  it("manifest dimensions are consistent for image layers", () => {
    const manifest = loadManifest();
    for (const layer of manifest.layers) {
      if (layer.type === "image" && layer.dimensions) {
        assert.ok(Array.isArray(layer.dimensions) && layer.dimensions.length === 2,
          `layer "${layer.name}" dimensions must be [w, h]`);
        assert.ok(layer.dimensions[0] > 0 && layer.dimensions[1] > 0,
          `layer "${layer.name}" dimensions must be positive`);
      }
    }
  });
});
