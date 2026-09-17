import type { Script } from "../scriptWriter";
import type { StyleType } from "../../pipeline/db";
import { getStyleSpec, assertNarratorModeMatches } from "../../pipeline/styleSpec";
import { getPlatformSpec } from "../../pipeline/platformSpec";

export interface ScriptValidationResult {
  status: "ok" | "degraded" | "failed";
  hardFailures: string[];
  softWarnings: string[];
}

// Heuristic only — a real "is this actually a compelling call to action" judgment needs an LLM
// critic (the ScriptCritic repair-loop agent, not yet built). This deterministic pass exists to
// catch the loud, unambiguous failures for free, before spending a token on a subjective check.
const CTA_MARKERS = [
  "follow", "subscribe", "comment", "share", "save this", "try this", "tag someone",
  "click", "tap", "swipe up", "link in bio", "sign up", "join", "download", "drop a",
  "let me know", "dm me", "check out", "learn more",
];

function hasCtaMarker(text: string): boolean {
  const lower = text.toLowerCase();
  return CTA_MARKERS.some((m) => lower.includes(m));
}

/**
 * Pure deterministic validation pass on a generated Script — zero LLM tokens.
 * Mirrors the Researcher's Layer-A validator pattern (src/agents/researcher/validators.ts).
 */
export function validateScript(script: Script, styleType: StyleType, platform?: string): ScriptValidationResult {
  const hardFailures: string[] = [];
  const softWarnings: string[] = [];

  const spec = getStyleSpec(styleType);
  const [minScenes, maxScenes] = spec.sceneCountRange;
  const sceneCount = script.scenes.length;
  if (sceneCount < minScenes || sceneCount > maxScenes) {
    hardFailures.push(`H_SCENE_COUNT: ${styleType} requires ${minScenes}-${maxScenes} scenes (got ${sceneCount})`);
  }

  const narratorCheck = assertNarratorModeMatches(styleType, script.scenes);
  if (!narratorCheck.ok) {
    hardFailures.push(
      `H_NARRATOR_MODE: ${styleType} expects '${narratorCheck.expected}' narration but scenes are '${narratorCheck.actual}'`
    );
  }

  const platformSpec = getPlatformSpec(platform);
  const [minSeconds, maxSeconds] = platformSpec.targetDurationRange;
  const totalSeconds = script.meta.totalSeconds;
  const tolerance = 0.2; // ±20% soft band around the platform's target window
  const hardMin = minSeconds * (1 - tolerance);
  const hardMax = maxSeconds * (1 + tolerance);
  if (totalSeconds < hardMin || totalSeconds > hardMax) {
    hardFailures.push(
      `H_DURATION: ${totalSeconds}s is outside ${platformSpec.label}'s window (${minSeconds}-${maxSeconds}s, ±${tolerance * 100}% tolerance)`
    );
  } else if (totalSeconds < minSeconds || totalSeconds > maxSeconds) {
    softWarnings.push(
      `S_DURATION_DRIFT: ${totalSeconds}s is outside ${platformSpec.label}'s target window (${minSeconds}-${maxSeconds}s) but within tolerance`
    );
  }

  const lastScene = script.scenes[script.scenes.length - 1];
  if (platformSpec.requiresCta && (!lastScene || !hasCtaMarker(lastScene.audio.text))) {
    softWarnings.push("S_CTA_UNCLEAR: final scene doesn't contain a recognizable call-to-action phrase — verify manually");
  }

  let status: "ok" | "degraded" | "failed" = "ok";
  if (hardFailures.length > 0) status = "failed";
  else if (softWarnings.length > 0) status = "degraded";

  return { status, hardFailures, softWarnings };
}
