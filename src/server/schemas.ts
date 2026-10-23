import { z } from "zod";
import type { Request, Response, NextFunction } from "express";

/**
 * Request body schemas for the JSON routes.
 *
 * Handlers used to cast `req.body as {...}`, which checks nothing at runtime.
 * These check type and size, and leave value rules (which styles, which
 * platforms) to the handlers that already enforce them, so a schema cannot
 * reject a request the dashboard sends today. Objects are loose: unknown keys
 * pass through untouched.
 */

/**
 * Draft ids become directory names under the output folder, and a client may
 * choose one (mintDraftId keeps an id it is given). Anything but this shape
 * could climb out of that folder: `../../x`.
 */
export const DRAFT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const DraftId = z.string().regex(DRAFT_ID_PATTERN, "invalid draft id");

export function isValidDraftId(id: unknown): id is string {
  return typeof id === "string" && DRAFT_ID_PATTERN.test(id);
}

/** For `router.param(...)`: rejects a malformed id before any handler runs. */
export function draftIdParam(_req: Request, res: Response, next: NextFunction, value: string): void {
  if (!isValidDraftId(value)) {
    res.status(400).json({ error: "invalid draft id" });
    return;
  }
  next();
}

const Id = z.string().min(1).max(128);
const Short = z.string().max(200);
const Label = z.string().max(64);
/** Pasted research and documents. Well past any real article. */
const LongText = z.string().max(500_000);
const Seconds = z.number().finite().min(0).max(24 * 3600);

export const Bodies = {
  // drafts
  activeVariant: z.looseObject({ variantId: Id.optional() }),
  reviseScript: z.looseObject({
    draftId: DraftId.optional(),
    feedbackText: z.string().max(10_000).optional(),
    activeTab: Label.optional(),
  }),
  research: z.looseObject({
    sourceText: LongText.optional(),
    draftId: DraftId.optional(),
    platform: Label.optional(),
    styleType: Label.optional(),
    audienceHint: z.string().max(2_000).optional(),
    enableWebGrounding: z.boolean().optional(),
    deliveryPreset: Label.optional(),
  }),
  draftScript: z.looseObject({
    researchText: LongText.optional(),
    draftId: DraftId.optional(),
    styleType: Label.optional(),
    platform: Label.optional(),
    forceRedraft: z.boolean().optional(),
    enableWebGrounding: z.boolean().optional(),
    deliveryPreset: Label.optional(),
  }),
  publishDraft: z.looseObject({ draftId: DraftId.optional(), variantId: Id.optional(), platform: Label.optional() }),

  // style
  configureVisuals: z.looseObject({
    draftId: DraftId.optional(),
    styleType: Label.optional(),
    avatarId: z.string().max(200).nullable().optional(),
    themeColors: z.array(z.string().max(64)).max(16).optional(),
    artStyle: Short.optional(),
  }),
  recommendFromTopic: z.looseObject({ researchText: LongText.optional() }),
  draftOnly: z.looseObject({ draftId: DraftId.optional() }),
  confirmStyle: z.looseObject({ draftId: DraftId.optional(), plan: z.record(z.string(), z.unknown()).optional() }),

  // render
  renderVideo: z.looseObject({
    draftId: DraftId.optional(),
    size: Label.optional(),
    preset: Label.optional(),
    remarks: z.string().max(5_000).optional(),
    music: z.boolean().optional(),
    musicBrief: z.string().max(1_000).optional(),
    // Relative to the mixer's default. Past +12 dB the bed drowns the voice.
    musicGainDb: z.number().finite().min(-40).max(12).optional(),
  }),
  exportPresets: z.looseObject({ presets: z.array(Label).max(20).optional(), destination: Label.optional() }),
  recordDisclosure: z.looseObject({
    destination: Label.optional(),
    aiLabel: z.enum(["label", "none"]).optional(),
    reason: z.string().max(500).optional(),
  }),
  patchTimeline: z.looseObject({ draftId: DraftId.optional(), chatCommand: z.string().max(5_000).optional() }),

  // voice
  generateVoice: z.looseObject({
    draftId: DraftId.optional(),
    variantId: Id.optional(),
    voiceId: z.string().max(128).optional(),
    force: z.boolean().optional(),
    vocalFx: Label.optional(),
  }),

  // timeline
  removeRanges: z.looseObject({
    segmentId: Id.optional(),
    ranges: z.array(z.looseObject({ start: Seconds, end: Seconds, label: Short.optional() })).max(500).optional(),
  }),
  rhythmApply: z.looseObject({ platform: Label.optional() }),

  // media
  transcribe: z.looseObject({ force: z.boolean().optional() }),
  moments: z.looseObject({ prompt: z.string().max(1_000).optional() }),
  toTimeline: z.looseObject({
    moments: z.array(z.looseObject({ startSeconds: Seconds, endSeconds: Seconds, title: Short.optional() })).max(200).optional(),
    startSeconds: Seconds.optional(),
    endSeconds: Seconds.optional(),
  }),
  reframe: z.looseObject({
    detector: z.enum(["center", "vision"]).optional(),
    targetAspect: z.number().finite().min(0.1).max(10).optional(),
    // Below 0.25 s the vision detector fires a paid call per handful of frames.
    sampleIntervalSeconds: z.number().finite().min(0.25).max(60).optional(),
  }),

  // avatars
  mapLocal: z.looseObject({ speakerId: Label.optional(), filename: z.string().max(255).optional() }),
  animateReal: z.looseObject({ draftId: DraftId.optional(), host: z.enum(["A", "B"]).optional() }),

  // analytics
  registerPricing: z.looseObject({
    provider: Label,
    modelOrAction: z.string().min(1).max(128),
    unitType: Label,
    pricePerUnitUsd: z.number().finite().min(0).max(1_000),
    displayName: Short.optional(),
    notes: z.string().max(2_000).optional(),
  }),
  recalculatePricing: z.looseObject({ provider: Label, modelOrAction: z.string().min(1).max(128) }),

  // topic pipeline
  topicPipeline: z.looseObject({
    topic: z.string().max(1_000).optional(),
    videoProvider: Label.optional(),
    manualResearch: z.array(z.looseObject({ source: Short, text: LongText })).max(20).optional(),
  }),
};
