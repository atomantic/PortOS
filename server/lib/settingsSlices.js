/**
 * The settings slice tables: the one validator table PUT /api/settings and PATCH /api/settings/slice both validate through.
 *
 * `SETTINGS_SLICE_VALIDATORS` validates a WHOLE slice (the merged result of a write, or the slice a PUT carries). `settingsSlicePartialSchemas` narrows what a PATCH request may carry: the explicit table below for the media/local-LLM slices that always had a strict partial,
 * plus a partial derived from the validator table for every slice in `PATCHABLE_VALIDATOR_SLICES` (so a slice has one schema, not two to keep in step). A top-level key with no row in either table is not a setting a client may write: `isKnownSettingsRoot` is what the PUT refuses on.
 */

import { z } from './schema/index.js';
import { instanceAppIconIds } from './http/instanceAppIcons.js';
import { isPlainObject, POLLUTING_KEYS } from './objects.js';
import { partialWithoutDefaults } from './zodCompat.js';
import { IMAGE_GEN_MODES } from './generationModes.js';
import {
  localLlmSettingsSchema, autoUpdateSettingsSchema, softwareAutoMaintenanceSettingsSchema, autofixerSettingsSchema, creativeDirectorSettingsSchema, creativeProvidersSettingsSchema, musicSettingsSchema,
  seriesAutopilotSettingsSchema, imageGenGrokSettingsSchema, imageGenAgySettingsSchema, imageGenFalSettingsSchema, imageGenRunwaySettingsSchema,
  imageGenHiggsfieldSettingsSchema, imageGenGoogleSettingsSchema, imageGenGeminiSettingsSchema, renderDefaultsSettingsSchema, videoGenSettingsSchema,
  onboardingSettingsSchema, timezoneSettingSchema, themeSettingSchema, themeModeSettingSchema, themeEffectsSettingSchema, mortalloomSettingsSchema, messagesSettingsSchema, overlayParsedSlice,
  googlePlacementFields, renderFormSettingsSchema,
} from './settingsValidation.js';
import { voiceConfigPatchSchema } from './voice/voiceValidation.js';
import { codeReviewSettingsSchema, orchestrationProfilesSettingsSchema } from './cos/cosValidation.js';
import { imessageConfigSchema, signalConfigSchema, spotifyConfigSchema, youtubeConfigSchema } from './mediaValidation.js';
import { pipelineEditorialChecksSettingsSchema } from './pipeline/pipelineValidation.js';
import { privacySettingsSchema } from './privacyValidation.js';
import { filmLookSavedPresetsSchema } from './film/filmLookValidation.js';
import { dockerContainmentSettingsSchema } from './dockerContainment/settingsValidation.js';
import { codeAnimationExecutionArmedSchema } from './codeAnimation/containment.js';
import { harnessSettingsSchema, credentialBootstrapsSettingsSchema } from './providerValidation.js';
import { backupConfigSchema } from './backupValidation.js';
import { sharingSettingsPatchSchema } from './sharingValidation.js';
import {
  locationSettingsSchema, hideFirstRunCardSchema, networkSetupPreferenceSchema, settingsEmbeddingsSchema, memoryClassifierSettingsSchema, defaultModelSettingsSchema,
  apiAccessSettingsSchema, instanceFeatureSettingsSchema, instanceFeatureGroupSettingsSchema,
} from './instanceSettingsValidation.js';
import { featurePrioritySettingsSchema } from './featurePriorityValidation.js';
import { layeredIntelligenceSettingsSchema } from './appValidation.js';
import { subscriptionCostsMapSchema, subscriptionPlanTiersMapSchema, usageApiBilledInstanceIdsSchema } from './usageValidation.js';
import { untrustedContentSettingsSchema } from './untrustedContent.js';
import { decisionClassifierSettingsSchema } from './decisionEngineSettings.js';
import { skillsSettingsSchema } from './skillsValidation.js';
import { agentContextSettingsSchema } from './agent/agentContextValidation.js';
import { federationSettingsSchema } from './federatedMediaValidation.js';
import { tasteMemorySettingsSchema } from './digitalTwin/tasteMemorySettings.js';

// Declarative slice → schema table. Each slice is validated only when present
// (`!== undefined`), so null/false/'' payloads are checked like any other value.
// Dotted paths reach nested slices (the imageGen parent stays polymorphic; only
// its per-backend sub-slices have schemas). Federation routing and the local
// Python path also need checks beyond their schemas.
export const SETTINGS_SLICE_VALIDATORS = [
  ['orchestrationProfiles', orchestrationProfilesSettingsSchema],
  ['filmLookPresets', filmLookSavedPresetsSchema],
  ['untrustedContent', untrustedContentSettingsSchema],
  ['decisionClassifiers', decisionClassifierSettingsSchema],
  ['skills', skillsSettingsSchema],
  ['harnesses', harnessSettingsSchema],
  ['credentialBootstraps', credentialBootstrapsSettingsSchema],
  ['backup', partialWithoutDefaults(backupConfigSchema)],
  ['autoUpdate', autoUpdateSettingsSchema],
  ['softwareAutoMaintenance', softwareAutoMaintenanceSettingsSchema],
  ['autofixer', autofixerSettingsSchema.partial()],
  ['codeReview', codeReviewSettingsSchema.partial()],
  ['creativeDirector', creativeDirectorSettingsSchema.partial()],
  ['creativeProviders', creativeProvidersSettingsSchema],
  ['music', musicSettingsSchema.partial()],
  ['location', locationSettingsSchema],
  ['networkSetupPreference', networkSetupPreferenceSchema],
  ['onboarding', onboardingSettingsSchema],
  ['hideFirstRunCard', hideFirstRunCardSchema],
  ['embeddings', settingsEmbeddingsSchema.partial()],
  ['memoryClassifier', memoryClassifierSettingsSchema],
  ['defaultModel', defaultModelSettingsSchema],
  ['localLlm', localLlmSettingsSchema],
  ['imessage', imessageConfigSchema.partial()],
  ['signal', signalConfigSchema.partial()],
  ['spotify', spotifyConfigSchema.partial()],
  ['youtube', youtubeConfigSchema.partial()],
  ['apiAccess', apiAccessSettingsSchema.partial()],
  ['dockerContainment', dockerContainmentSettingsSchema],
  ['codeAnimationExecutionArmed', codeAnimationExecutionArmedSchema.nullable()],
  ['instanceFeatures', instanceFeatureSettingsSchema],
  ['instanceFeatureGroups', instanceFeatureGroupSettingsSchema],
  ['featurePriorities', featurePrioritySettingsSchema],
  ['agentContext', agentContextSettingsSchema],
  ['tasteMemory', tasteMemorySettingsSchema],
  ['pipelineEditorialChecks', pipelineEditorialChecksSettingsSchema.partial()],
  ['privacy', privacySettingsSchema.partial()],
  ['seriesAutopilot', seriesAutopilotSettingsSchema.partial()],
  ['imageGen.grok', imageGenGrokSettingsSchema.partial()],
  ['imageGen.agy', imageGenAgySettingsSchema.partial()],
  ['imageGen.runway', imageGenRunwaySettingsSchema.partial()],
  ['imageGen.fal', imageGenFalSettingsSchema.partial()],
  ['imageGen.higgsfield', imageGenHiggsfieldSettingsSchema.partial()],
  ['imageGen.google', imageGenGoogleSettingsSchema.partial()],
  ['imageGen.gemini', imageGenGeminiSettingsSchema.partial()],
  ['renderDefaults', renderDefaultsSettingsSchema],
  ['videoGen', videoGenSettingsSchema],
  ['layeredIntelligence', layeredIntelligenceSettingsSchema.partial()],
  ['subscriptionCosts', subscriptionCostsMapSchema],
  ['subscriptionPlanTiers', subscriptionPlanTiersMapSchema],
  ['usageApiBilledInstanceIds', usageApiBilledInstanceIdsSchema],
  ['sharingDisplayName', sharingSettingsPatchSchema.shape.sharingDisplayName],
  ['sharingBio', sharingSettingsPatchSchema.shape.sharingBio],
  ['federation', federationSettingsSchema],
  // Plain settings that had no validator while the PUT stored unknown keys unchecked.
  ['timezone', timezoneSettingSchema],
  ['videoAudioTrackLimit', z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)],
  ['theme', themeSettingSchema],
  ['themeMode', themeModeSettingSchema],
  ['themeEffects', themeEffectsSettingSchema],
  ['instanceAppIcon', z.enum(instanceAppIconIds)],
  ['mortalloom', mortalloomSettingsSchema],
  ['messages', messagesSettingsSchema],
  // The Voice page's root is validated field by field with the schema of its dedicated writer (PUT /api/voice/config).
  ['voice', voiceConfigPatchSchema],
];


const explicitSlicePartialSchemas = {
  ...Object.fromEntries(Object.entries(localLlmSettingsSchema.shape)
    .map(([runtime, schema]) => [`localLlm.${runtime}`, schema.unwrap()])),
  // The Media settings drawer (ImageGenTab) saves field-by-field through these
  // so a sibling panel's later patch (VideoGen's LocalSetupPanel writing
  // `imageGen.local.pythonPath`) survives a drawer save. Cleared strings travel
  // as '' (every reader falls back on a blank); the two pins that readers
  // coerce with `||` accept null so an un-pin needs no sentinel string.
  imageGen: z.object({
    mode: z.enum(IMAGE_GEN_MODES).optional(),
    // Legacy flat field, kept populated beside `imageGen.external.sdapiUrl`.
    sdapiUrl: z.string().max(500).optional(),
  }).strict(),
  'imageGen.external': z.object({
    sdapiUrl: z.string().max(500).optional(),
    cleanC2PA: z.boolean().optional(),
    denoise: z.boolean().optional(),
  }).strict(),
  'imageGen.local': z.object({
    pythonPath: z.string().max(500).nullable().optional(),
    modelId: z.string().max(300).nullable().optional(),
    cleanC2PA: z.boolean().optional(),
    denoise: z.boolean().optional(),
  }).strict(),
  'imageGen.codex': z.object({
    enabled: z.boolean().optional(),
    codexPath: z.string().max(500).optional(),
    model: z.string().max(300).optional(),
    effort: z.string().max(40).optional(),
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    cleanC2PA: z.boolean().optional(),
    denoise: z.boolean().optional(),
  }).strict(),
  'imageGen.grok': imageGenGrokSettingsSchema.strict(),
  'imageGen.agy': imageGenAgySettingsSchema.strict(),
  'imageGen.fal': imageGenFalSettingsSchema.strict(),
  'imageGen.runway': imageGenRunwaySettingsSchema.strict(),
  'imageGen.higgsfield': imageGenHiggsfieldSettingsSchema.strict(),
  'imageGen.google': imageGenGoogleSettingsSchema.strict(),
  'imageGen.gemini': imageGenGeminiSettingsSchema.strict(),
  // Keep accepting the retired inbound API's settings slice from older clients.
  'imageGen.expose': z.object({ a1111: z.boolean().optional() }).strict(),
  renderDefaults: renderDefaultsSettingsSchema,
  videoGen: videoGenSettingsSchema.pick({
    mode: true, defaultModelId: true, displaySleep: true,
    grok: true, gemini: true, fal: true, runway: true, reactor: true, higgsfield: true, google: true, vivix: true,
  }).partial().strict(),
  'videoGen.grok': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  'videoGen.gemini': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  'videoGen.fal': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  'videoGen.runway': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  'videoGen.higgsfield': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  'videoGen.vivix': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  // The credential is write-only through PUT /api/settings/credentials/google, never this slice.
  'videoGen.google': z.object({ ...googlePlacementFields, parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  'videoGen.reactor': z.object({ parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  pipeline: z.object({ imageGen: renderFormSettingsSchema.nullable().optional() }).strict(),
  writersRoom: z.object({ imageGen: renderFormSettingsSchema.nullable().optional() }).strict(),
  seriesAutopilot: partialWithoutDefaults(seriesAutopilotSettingsSchema),
  pipelineEditorialChecks: pipelineEditorialChecksSettingsSchema.partial(),
  autoUpdate: autoUpdateSettingsSchema,
  softwareAutoMaintenance: softwareAutoMaintenanceSettingsSchema,
  // The Chiptune panel and the Music Designer each own one sub-slice, so a save
  // from either cannot drop the other's prefs or a template saved elsewhere.
  'music.chiptune': musicSettingsSchema.shape.chiptune.unwrap().strict(),
  'music.designer': musicSettingsSchema.shape.designer.unwrap().strict(),
};

// Object slices a client may write through the slice PATCH that carry no explicit strict partial above: their partial comes from the validator table.
// `partialWithoutDefaults` rebuilds the object from its shape, so a refinement (location's both-or-neither) is not applied to the
// request partial — the write re-checks the MERGED slice against the whole schema, which is where such a rule can actually be judged.
// Executable-policy parents, credentials and auth keep their dedicated routes and are deliberately absent.
const PATCHABLE_VALIDATOR_SLICES = [
  'apiAccess', 'agentContext', 'autofixer', 'backup', 'codeReview', 'creativeProviders', 'defaultModel', 'embeddings', 'federation', 'imessage',
  'location', 'messages', 'mortalloom', 'signal', 'spotify', 'tasteMemory', 'untrustedContent', 'youtube',
];
const validatorFor = (path) => SETTINGS_SLICE_VALIDATORS.find(([candidate]) => candidate === path)[1];
const derivedSlicePartialSchemas = Object.fromEntries(
  PATCHABLE_VALIDATOR_SLICES.filter((path) => !(path in explicitSlicePartialSchemas))
    .map((path) => [path, partialWithoutDefaults(validatorFor(path))]),
);

export const settingsSlicePartialSchemas = Object.freeze({ ...derivedSlicePartialSchemas, ...explicitSlicePartialSchemas });

const KNOWN_SETTINGS_ROOTS = new Set([
  ...SETTINGS_SLICE_VALIDATORS.map(([path]) => path.split('.')[0]),
  ...Object.keys(settingsSlicePartialSchemas).map((path) => path.split('.')[0]),
]);
/** Whether `key` is a top-level settings key some validator table owns — the PUT refuses any other. */
export const isKnownSettingsRoot = (key) => KNOWN_SETTINGS_ROOTS.has(key);


// Keys a slice no longer has, which its strict schema would refuse. A stored copy can outlive its migration (a scoped restore brings back an old
// settings.json, not an unapplied migration), and a tab from before an update still sends one.
const RETIRED_SLICE_KEYS = { codeReview: ['goalFidelity'] };
/** `slice` without the retired keys of `slicePath`; anything else is returned as is. */
export const withoutRetiredSliceKeys = (slicePath, slice) => {
  const retired = RETIRED_SLICE_KEYS[slicePath];
  if (!retired || !isPlainObject(slice)) return slice;
  return Object.fromEntries(Object.entries(slice).filter(([key]) => !retired.includes(key)));
};

// Check raw JSON before Zod can strip a dangerous key. Arrays can contain
// nested objects too; none may smuggle prototype-related property names.
// An explicit stack, not recursion: a deeply nested body must reach the
// validator as a 400, not exhaust the call stack first.
const hasPollutingKey = (value) => {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object') continue;
    for (const [key, child] of Object.entries(current)) {
      if (POLLUTING_KEYS.has(key)) return true;
      pending.push(child);
    }
  }
  return false;
};

export const settingsSlicePatchSchema = z.preprocess((value, ctx) => {
  if (hasPollutingKey(value)) {
    ctx.addIssue({ code: 'custom', message: 'Prototype-related keys are forbidden' });
  }
  return value;
}, z.object({
  slicePath: z.enum(Object.keys(settingsSlicePartialSchemas)),
  partial: z.record(z.unknown()),
}).strict().transform(({ slicePath, partial }, ctx) => {
  const submitted = withoutRetiredSliceKeys(slicePath, partial);
  const result = settingsSlicePartialSchemas[slicePath].safeParse(submitted);
  if (!result.success) {
    for (const issue of result.error.issues) {
      ctx.addIssue({ ...issue, path: ['partial', ...issue.path] });
    }
    return z.NEVER;
  }
  return { slicePath, partial: overlayParsedSlice(submitted, result.data) };
}));

