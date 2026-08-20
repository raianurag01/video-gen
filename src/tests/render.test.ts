import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveAeRenderPath } from "../core/healthCheck";
import { loadManifest, validateAssets } from "../pipeline/render";

describe("Render Module Tests", () => {
  it("resolveAeRenderPath returns string or null (does not throw)", () => {
    const result = resolveAeRenderPath();
    assert.ok(result === null || typeof result === "string", "must return string or null");
  });

  it("loadManifest loads and parses the template manifest", () => {
    const manifest = loadManifest();
    assert.ok(manifest.templateVersion, "must have templateVersion");
    assert.ok(manifest.composition, "must have composition");
    assert.ok(manifest.layers.length > 0, "must have at least one layer");
  });

  it("validateAssets catches missing file references", () => {
    const manifest = loadManifest();
    // Provide a file path that doesn't exist for an image layer
    const imageLayers = manifest.layers.filter((l: any) => l.type === "image" && l.required);
    if (imageLayers.length === 0) return; // skip if no required image layers

    const assets: Record<string, string> = { [imageLayers[0].name]: "/nonexistent/file.png" };
    // Fill in other required layers
    for (const layer of manifest.layers) {
      if (layer.required && !assets[layer.name]) {
        assets[layer.name] = layer.type === "text" ? "test" : "/nonexistent/other.tmp";
      }
    }

    const errors = validateAssets(manifest, assets);
    assert.ok(errors.length > 0, "should catch nonexistent file");
    assert.ok(errors.some((e: string) => e.includes("not found")), "error should mention 'not found'");
  });
});
