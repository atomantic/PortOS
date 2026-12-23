/**
 * Zod schemas for the settings slices: media, render, local LLM, music and the plain top-level settings.
 *
 * The tables that assemble them for the two write primitives live in settingsSlices.js.
 *
 * Moved out of the retired catch-all validation.js (#16828); the route family that consumes these schemas imports this module directly.
 */

import { recipeIds } from './setupRecipes.js';
import { CREATIVE_PROVIDER_POLICIES } from './codeAnimation/benchmarkParams.js';
import { z } from './schema/index.js';
import { HHMM_STRICT_RE } from './timezone.js';
import { deepMerge, isPlainObject } from './objects.js';
import { isSplashCacheDiskGib, isSplashContextWindow, splashModelById } from './splashRuntime.js';
import { tuningSpecsFor } from './localModelTuning.js';
import {
  AUTO_UPDATE_CHANNELS, AUTO_UPDATE_MIN_INTERVAL_HOURS_MIN, AUTO_UPDATE_MIN_INTERVAL_HOURS_MAX,
  SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MIN, SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MAX,
  cloudModelIdString, GOOGLE_CREDENTIAL_MAX_LENGTH
} from './sharedSchemas.js';
import { isValidCronExpression } from './cronValidation.js';
import { providerRefSchema, emptyToUndefined, emptyToNull } from './zodCompat.js';
import { EFFORT_LEVELS } from './provider/providerModels.js';
import { isGitHubRepoUrl } from './repoUrl.js';
import { RENDER_TARGET_BACKEND_AUTO, RENDER_TARGETS } from './renderTargets.js';
import { VIDEO_GEN_MODES, QUEUEABLE_IMAGE_MODES, IMAGE_GEN_MODES } from './generationModes.js';
import { GOOGLE_PROJECT_ID_PATTERN, GOOGLE_LOCATION_PATTERN } from './googleCloudConfig.js';
import { isHeaderSafeKey, headerSafeKeyMessage } from './headerSafeKey.js';
import { RUNWAY_IMAGE_MODEL_IDS, RUNWAY_IMAGE_RESOLUTIONS } from './runwayImageModels.js';
import { isPlausibleFalEndpointId } from './falImageModels.js';
import { HIGGSFIELD_IMAGE_MODEL_IDS } from './higgsfieldImageModels.js';
import { GOOGLE_IMAGE_MODEL_IDS } from './googleImageModels.js';
import { MAX_IMAGE_EDGE } from './image/imageLimits.js';

const gpuReservationTime = z.string().datetime({ offset: true });
export const gpuQuietHoursScheduleSchema = z.object({
  enabled: z.boolean(),
  start: z.string().regex(HHMM_STRICT_RE),
  end: z.string().regex(HHMM_STRICT_RE),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7)
    .refine((days) => new Set(days).size === days.length, 'Days must be unique').optional(),
}).strict().refine(({ enabled, start, end }) => !enabled || start !== end, 'Start and end must differ');

export const gpuReservationRequestSchema = z.object({
  reservedUntil: gpuReservationTime,
}).strict();

export const gpuQuietHoursScheduleRequestSchema = z.object({
  schedule: gpuQuietHoursScheduleSchema.nullable(),
}).strict();

// Automatic PortOS self-update (Update tab). Stored under the top-level
// `autoUpdate` key and OFF by default — an install must never start restarting
// itself merely because it upgraded into this code. The accepted interpretation
// of a sparse slice (omitted channel, omitted interval) is `sharedSchemas.js`'s
// `resolveAutoUpdateConfig`, which the scheduler and the settings GET both read
// through, so this boundary schema cannot drift away from it.
export const autoUpdateSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  channel: z.enum(AUTO_UPDATE_CHANNELS).optional(),
  // Hours to wait after the last update before looking for an idle window.
  minIntervalHours: z.number().min(AUTO_UPDATE_MIN_INTERVAL_HOURS_MIN).max(AUTO_UPDATE_MIN_INTERVAL_HOURS_MAX).optional(),
  // Whether a checkout no script may safely repair queues a CoS agent.
  resolveBlockersWithAgent: z.boolean().optional(),
}).strict();

// Automatic software maintenance (Settings → Software). Default-off for master
// and every category toggle (ETHOS.md §4); sparse slices resolve through
// `resolveSoftwareAutoMaintenanceConfig` in `sharedSchemas.js`.
export const softwareAutoMaintenanceSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  minIntervalHours: z.number()
    .min(SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MIN)
    .max(SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MAX)
    .optional(),
  autoRepairHomebrewFallout: z.boolean().optional(),
  upgradeSafeHomebrewFormulae: z.boolean().optional(),
  updateYtDlp: z.boolean().optional(),
  updateHarnesses: z.boolean().optional(),
}).strict();

// Scheduled Series Autopilot (#2174). Machine-local per-series cron schedules
// that fire `startSeriesAutopilot` unattended — the AI Provider Usage Policy's
// sanctioned "scheduled automation" exception. Stored under the top-level
// `seriesAutopilot` settings key (NOT on the federated series record — a
// schedule that synced to a peer would double-run the same series). Each entry
// is OFF by default (`enabled` defaults false); the run itself still passes
// through the cos-domain autonomy gate + daily budget inside startSeriesAutopilot.
// provider/model are OPTIONAL overrides — when absent the run uses the series'
// own `series.llm` (or the active provider); the scheduler maps them to the
// pipeline's providerOverride/modelOverride. A blank provider/model (UI sentinel
// for "use the series default") is coerced to undefined so it doesn't pin an
// empty string. Other autopilot run options are intentionally NOT accepted here:
// there's no UI producing them, so a scheduled run uses the series' persisted
// defaults for those (add a field only when a control exists to set it).
// Cron syntax/range validation lives in the pure leaf `cronValidation.js` so the
// scheduler, every save boundary, and the browser cron editor share ONE
// implementation (#6634). Rejects a 5-token-but-out-of-
// range cron like `99 99 * * *` at the PUT boundary (a 400 the UI surfaces)
// instead of letting it be saved+enabled and then silently dropped by
// activeSchedules — which would leave the user with an "enabled" schedule that
// never fires (#2174).
const seriesAutopilotScheduleSchema = z.object({
  seriesId: z.string().min(1).max(64),
  enabled: z.boolean().optional().default(false),
  cron: z.string().min(1).max(120).refine(isValidCronExpression, 'invalid cron expression'),
  timezone: z.string().min(1).max(64).optional(),
  provider: z.preprocess((v) => (v === '' ? undefined : v), providerRefSchema.optional()),
  model: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).max(200).optional()),
  // Optional per-schedule reasoning effort (#3641), mapped to the run's
  // `effortOverride`. Validated against the union of accepted levels across
  // effort-capable CLIs; the runner clamps a level the chosen provider doesn't
  // offer and drops it for a provider with no effort control.
  effort: z.preprocess((v) => (v === '' ? undefined : v), z.enum(EFFORT_LEVELS).optional()),
  // Run every stage on the provider/model above, ignoring the per-stage pins
  // from the Prompts page. Absent falls through to the persisted
  // pipelineEditorialChecks setting, then off.
  overrideStagePins: z.boolean().optional(),
}).strict();

export const seriesAutopilotSettingsSchema = z.object({
  schedules: z.array(seriesAutopilotScheduleSchema).optional().default([]),
}).strict();

export const featureProviderConfigSchema = z.object({
  providerId: z.preprocess(emptyToUndefined, providerRefSchema.optional()),
  model: z.preprocess(emptyToUndefined, z.string().optional()),
});

// Autofixer settings extend the shared provider assignment with its isolation
// controls. `autoPromote` (default off) is the explicit promotion gate: when
// false the autonomous repair only STAGES a validated patch for review; when
// true a validated (and, if set, verified) diff is applied to the live checkout
// and the process restarted. `verifyCommand` runs in the isolated worktree
// before any change reaches live. See autofixer/sandbox.js.
export const autofixerSettingsSchema = featureProviderConfigSchema.extend({
  autoPromote: z.boolean().optional(),
  verifyCommand: z.preprocess(emptyToUndefined, z.string().max(500).optional()),
});

// Music settings slice (#2911). `chiptune` remembers the Track editor's last
// chiptune generation provider/model pin plus the publish preferences (target
// managed app + subdir inside its repo). `designer` (#4305) is the Generate
// tab's stepped music designer: its provider/model/effort pin plus optional
// meta-prompt overrides for the describe + lyrics steps (a blank override falls
// back to the shipped default server-side, in services/musicDesigner.js).
// Reuses the shared feature-provider shape so an empty-string picker value
// normalizes to unset. Every key stays optional so an older client PUTting only
// `{ chiptune }` — or only `{ designer }` — still validates.
export const musicSettingsSchema = z.object({
  chiptune: featureProviderConfigSchema.extend({
    publishAppId: z.preprocess(emptyToUndefined, z.string().max(120).optional()),
    publishSubdir: z.preprocess(emptyToUndefined, z.string().max(200).optional()),
  }).partial().optional(),
  designer: featureProviderConfigSchema.extend({
    effort: z.preprocess(emptyToUndefined, z.string().max(64).optional()),
    describeTemplate: z.preprocess(emptyToUndefined, z.string().max(8000).optional()),
    lyricsTemplate: z.preprocess(emptyToUndefined, z.string().max(8000).optional()),
  }).partial().optional(),
});

// Creative Director settings slice. Each LLM-backed stage can pin its own
// provider/model instead of inheriting the system default. `evaluation` is a
// direct vision API call (blank = auto-pick a local vision model, else fall
// back to the coding agent); treatment and plan run as CoS agent tasks.
// Reuses the shared feature-provider shape so an empty-string picker value
// normalizes to unset.
// Install default for Code Animation and the creative tools it dispatches.
// Absent means local-free. A run may override it.
export const creativeProvidersSettingsSchema = z.object({
  policy: z.enum(CREATIVE_PROVIDER_POLICIES).optional(),
}).strict();

export const creativeDirectorSettingsSchema = z.object({
  treatment: featureProviderConfigSchema.partial().optional(),
  plan: featureProviderConfigSchema.partial().optional(),
  evaluation: featureProviderConfigSchema.partial().optional(),
});

// Grok Imagegen settings slice (`imageGen.grok`) — the Grok Build CLI backend
// (#2859). No model/effort knobs: grok's image tools run on xAI's fixed image
// backend, so only the enable gate, binary path, default aspect ratio, and
// per-mode cleaner flags are stored. `''` sentinels from the UI preprocess to
// undefined (same convention as other CLI provider slices); aspectRatio is
// constrained to the `N:M` shape the grok tool accepts so a hand-edited
// settings.json can't inject arbitrary prompt text.
export const imageGenGrokSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  grokPath: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(500).optional()),
  aspectRatio: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().regex(/^\d{1,2}:\d{1,2}$/, 'aspect ratio must look like 16:9').optional()),
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
});

const agyImageModelSchema = z.preprocess(
  (v) => (v === '' ? undefined : v),
  cloudModelIdString('model must be a valid Agy model id').optional(),
);

// Per-surface render defaults (`settings.renderDefaults`, #3231 Phase 2) —
// one optional entry per render target, each pinning a backend and/or a cloud
// model for that surface. `'auto'`, `''`, and null all mean "no pin — fall
// through to the install default" (renderTargetDefaults normalizes them).
// Deliberately TOLERANT of unknown keys at both levels (no `.strict()`): the
// Settings UI round-trips the WHOLE stored object on every save, so after a
// version rollback (or a newer client against an older server) a target/field
// this build doesn't know would otherwise 400 every Image Gen save until the
// user hand-edits settings.json — the same forward-compat call the settings
// route makes for catalogUserTypes. Settings saves overlay parsed fields on
// the request so a newer build's pins survive the round-trip.
// Known fields keep full enum/charset enforcement (that's what stops a bad
// model id reaching a CLI argv); the known-key alphabet is RENDER_TARGETS from
// lib/renderTargets.js, which the client re-exports rather than mirrors.
const renderTargetModelSchema = z.preprocess(
  (v) => (v === '' ? null : v),
  cloudModelIdString('model must be a valid model id').nullable().optional(),
);
// Shared by the per-target entries and `videoGenSettingsSchema.mode` below —
// one copy of the video-backend pin alphabet.
const videoModePinSchema = z.enum([RENDER_TARGET_BACKEND_AUTO, ...VIDEO_GEN_MODES]).nullable().optional();
const renderTargetEntrySchema = z.object({
  imageMode: z.enum([RENDER_TARGET_BACKEND_AUTO, ...QUEUEABLE_IMAGE_MODES]).nullable().optional(),
  imageModel: renderTargetModelSchema,
  videoMode: videoModePinSchema,
  videoModel: renderTargetModelSchema,
});
// A null entry is an explicit "no pin for this surface": the slice PATCH merges
// per target, so clearing one must be sent as a value, not an omitted key.
export const renderDefaultsSettingsSchema = z.object(
  Object.fromEntries(RENDER_TARGETS.map((t) => [t, renderTargetEntrySchema.nullable().optional()])),
);

// '' is stored, not dropped, so a cleared field falls back (the service account's
// project or express mode; the default region) instead of keeping the old value.
export const googlePlacementFields = {
  projectId: z.union([z.literal(''), z.string().trim().regex(GOOGLE_PROJECT_ID_PATTERN, 'Not a Google Cloud project id')]).optional(),
  location: z.union([z.literal(''), z.string().trim().regex(GOOGLE_LOCATION_PATTERN, 'Not a Google Cloud region')]).optional(),
};

// Hosted provider key: '' clears. Validated untrimmed, so a pasted trailing
// newline is refused with the setting named rather than silently altered.
// `allowJson` lets Google's service-account JSON (spaces/newlines are legal) through.
const hostedApiKeySchema = (label, max, { allowJson = false } = {}) => z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().max(max).refine(
    (v) => isHeaderSafeKey(v) || (allowJson && v.trim().startsWith('{')),
    { message: headerSafeKeyMessage(label) },
  ).optional(),
);

// Install-wide video render pin (`settings.videoGen`, #3231 Phase 4) — the
// third rung in resolveVideoMode's ladder (request → target pin → THIS →
// local). `'auto'`/`''`/null all mean "no pin — local". Tolerant of unknown
// keys for the same rollback/forward-compat reason as renderDefaults above.
// `defaultModelId` is the install-wide local video model choice used by the
// Video Gen form and pipeline video stages — typed here so a Settings save
// can't write junk to it.
export const videoGenSettingsSchema = z.object({
  mode: videoModePinSchema,
  defaultModelId: z.preprocess(emptyToNull, z.string().trim().max(64).nullable().optional()),
  // Opt-in macOS GPU-watchdog mitigation for local MLX video renders (mlx
  // #3267) — OFF by default, since a render is a short, attended action and
  // sleeping the screen unasked reads as a crash. Set true to have PortOS
  // sleep the display for the duration of a render; also settable per-render
  // (see the `displaySleep` field on POST /api/video-gen).
  displaySleep: z.boolean().optional(),
  grok: z.object({
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  gemini: z.object({
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  // fal.ai queue REST provider (#6213) — settings-stored key wins over the
  // FAL_KEY env var (same precedence as loras.js's Civitai key).
  fal: z.object({
    apiKey: hostedApiKeySchema('fal.ai', 200),
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  // reactor.inc fast-h3 provider (#6214) — same settings-wins-over-env
  // precedence as `fal` above.
  reactor: z.object({
    apiKey: hostedApiKeySchema('reactor.inc', 200),
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  // Runway developer API — same settings-wins-over-env (RUNWAYML_API_SECRET) precedence.
  runway: z.object({
    apiKey: hostedApiKeySchema('Runway', 200),
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  // Higgsfield developer API — KEY_ID:KEY_SECRET; settings win over HIGGSFIELD_API_KEY.
  higgsfield: z.object({
    apiKey: hostedApiKeySchema('Higgsfield', 400),
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  // Vivix developer API (W1.2 video); settings win over VIVIX_API_KEY.
  vivix: z.object({
    apiKey: hostedApiKeySchema('Vivix', 400),
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
  // Google Cloud Agent Platform: the credential is an API key or a service account
  // JSON key (settings win over GOOGLE_CLOUD_API_KEY). Project and region are plain settings.
  google: z.object({
    apiKey: hostedApiKeySchema('Google', GOOGLE_CREDENTIAL_MAX_LENGTH, { allowJson: true }),
    ...googlePlacementFields,
    parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  }).optional(),
});

// Runway images share the private video credential; only render settings live here.
export const imageGenRunwaySettingsSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.preprocess((v) => v === '' ? undefined : v, z.enum(RUNWAY_IMAGE_MODEL_IDS).optional()),
  resolution: z.enum(RUNWAY_IMAGE_RESOLUTIONS).optional(),
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
  // Run the provider delete (Runway asset / fal.ai stored files) once the output is saved locally.
  deleteAfterDownload: z.boolean().optional(),
});

// fal.ai Imagegen settings slice (`imageGen.fal`). The API key is NOT here —
// it is the fal.ai credential the video backend already owns (write-only via
// PUT /api/settings/credentials/fal). `model` must be a plausible fal.ai
// endpoint id. Curated ids are priced exactly; any other plausible id is kept
// and confirmed against the loaded image list before a paid render.
export const imageGenFalSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.preprocess(
    (v) => (v === '' || v == null ? undefined : v),
    z.string().trim().max(200).refine(isPlausibleFalEndpointId, 'Choose a fal.ai image endpoint').optional(),
  ),
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
  deleteAfterDownload: z.boolean().optional(),
});

// Higgsfield Imagegen slice (`imageGen.higgsfield`). The key is the shared
// video credential; `model` must name a catalog endpoint (lib/higgsfieldImageModels.js).
export const imageGenHiggsfieldSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.preprocess((v) => (v === '' ? undefined : v), z.enum(HIGGSFIELD_IMAGE_MODEL_IDS).optional()),
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
  deleteAfterDownload: z.boolean().optional(),
});

// Google Imagegen slice (`imageGen.google`). The credential, project and
// region are the shared `videoGen.google` ones; `model` must name a catalog id.
export const imageGenGoogleSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.preprocess((v) => (v === '' ? undefined : v), z.enum(GOOGLE_IMAGE_MODEL_IDS).optional()),
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
});

// Gemini Web Imagegen slice (`imageGen.gemini`). Drives gemini.google.com in
// the signed-in PortOS Browser (no API key or metered Cloud billing).
export const imageGenGeminiSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
});

export const imageGenAgySettingsSchema = z.object({
  enabled: z.boolean().optional(),
  agyPath: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(500).optional()),
  model: agyImageModelSchema,
  parallelLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  cleanC2PA: z.boolean().optional(),
  denoise: z.boolean().optional(),
});

// Mirrors `buildCurrentConfig` in services/llamaServerLifecycle.js. Lenient on
// nullables because an unset tuning flag is stored as null ("leave it off").
const nullableInt = (min, max) => z.number().int().min(min).max(max).nullable().optional();
const nullableText = (max) => z.string().max(max).nullable().optional();
const llamaSavedLaunchSchema = z.object({
  model: z.string().trim().min(1).max(500),
  draftModel: nullableText(500),
  projector: nullableText(500),
  specType: nullableText(100),
  port: nullableInt(1, 65535),
  host: nullableText(100),
  ctxSize: nullableInt(512, 1048576),
  nGpuLayers: nullableInt(0, 999),
  alias: nullableText(100),
  parallel: nullableInt(1, 16),
  batchSize: nullableInt(1, 8192),
  ubatchSize: nullableInt(1, 8192),
  threads: nullableInt(1, 256),
  flashAttn: z.boolean().nullable().optional(),
  cacheTypeK: nullableText(20),
  cacheTypeV: nullableText(20),
  draftMax: nullableInt(0, 256),
}).strict();

const mtplxLaunchTuningSchema = z.object(Object.fromEntries(
  tuningSpecsFor('mtplx').map((spec) => {
    if (spec.type === 'enum') return [spec.id, z.enum(spec.options).optional()];
    if (spec.type === 'boolean') return [spec.id, z.boolean().optional()];
    const number = z.number().min(spec.min).max(spec.max);
    return [spec.id, (spec.step ? number : number.int()).optional()];
  }),
)).strict();

// Local backend availability is machine-local configuration. Disabled means
// the user intentionally does not run that backend; it does not remove any
// installed models or prevent an explicit model-management action.
export const localLlmSettingsSchema = z.object({
  splash: z.object({
    contextWindow: z.number().refine(isSplashContextWindow).optional(),
    cacheDiskGib: z.union([z.literal('auto'), z.number()]).refine(isSplashCacheDiskGib).optional(),
    model: z.string().refine((id) => splashModelById(id) !== null).optional(),
    apiPresetOffered: z.boolean().optional(),
  }).strict().optional(),
  ollama: z.object({ disabled: z.boolean().optional() }).strict().optional(),
  lmstudio: z.object({ disabled: z.boolean().optional() }).strict().optional(),
  // Idle windows for the two PM2-managed model servers, in minutes. `0` = never
  // release the model, which is what every install did before this setting
  // existed and stays the default. Capped at a day: a longer window is
  // indistinguishable from "never" and is far likelier a units mix-up.
  llama: z.object({
    idleMinutes: z.number().int().min(0).max(1440).optional(),
    keepLoaded: z.boolean().optional(),
    pinned: z.boolean().optional(),
    // Start the saved launch line when PortOS boots (llamaServerAutoStart.js).
    autoStart: z.boolean().optional(),
    // The last explicit start's launch line, which the boot auto-start replays.
    // Written by the server on each successful start, never by a picker.
    launch: llamaSavedLaunchSchema.optional(),
  }).strict().optional(),
  mtplx: z.object({
    idleMinutes: z.number().int().min(0).max(1440).optional(),
    keepLoaded: z.boolean().optional(),
    pinned: z.boolean().optional(),
    // The saved launch line is used when a request starts MTPLX on demand.
    launch: z.object({
      model: z.string().trim().max(300).nullable().optional(),
      port: nullableInt(1, 65535),
      tuning: mtplxLaunchTuningSchema.optional(),
    }).strict().optional(),
  }).strict().optional(),
  slotstream: z.object({
    idleMinutes: z.number().int().min(0).max(1440).optional(),
    keepLoaded: z.boolean().optional(),
    pinned: z.boolean().optional(),
    launch: z.object({
      model: z.string().trim().max(300).nullable().optional(),
      port: z.number().int().min(1).max(65535)
        .refine((port) => port !== 11434, 'Port 11434 is reserved for Ollama. Choose another port.')
        .optional(),
      memoryGb: z.number().min(6).max(512).nullable().optional(),
    }).strict().optional(),
  }).strict().optional(),
}).strict();

// Only slices written by patchSettingsSlice callers belong on this mutation
// surface. Credentials/auth and executable-policy parents have dedicated APIs.
const renderFormNumberSchema = z.union([
  z.number().finite(),
  z.string().max(30).refine((value) => value === '' || Number.isFinite(Number(value)), 'Must be numeric or empty'),
]);
export const renderFormSettingsSchema = z.object({
  mode: z.enum(IMAGE_GEN_MODES).optional(),
  modelId: z.string().max(300).nullable().optional(),
  cloudModel: z.string().max(300).nullable().optional(),
  width: z.number().int().positive().max(MAX_IMAGE_EDGE).optional(),
  height: z.number().int().positive().max(MAX_IMAGE_EDGE).optional(),
  steps: renderFormNumberSchema.optional(),
  guidance: renderFormNumberSchema.optional(),
  cfgScale: renderFormNumberSchema.optional(),
  quantize: z.enum(['3', '4', '5', '6', '8']).optional(),
  seed: renderFormNumberSchema.optional(),
  negativePrompt: z.string().max(4000).optional(),
  extraStyle: z.string().max(4000).optional(),
}).strict();

const recipePreferenceSchema = z.object({
  decision: z.enum(['interested', 'remind_later', 'not_interested', 'reopen']).optional(),
  presentedRevision: z.number().int().nonnegative().optional(),
}).strict();
// The operator's own statement about backups PortOS cannot see. Recorded as
// asserted coverage, never treated as a verified snapshot.
export const recoveryCoverageSchema = z.object({ kind: z.enum(['time-machine', 'other', 'none']) }).strict();
export const onboardingSettingsSchema = z.object({
  welcomeRevision: z.number().int().nonnegative().optional(),
  recoveryCoverage: recoveryCoverageSchema.extend({ recordedAt: z.string().datetime() }).strict().optional(),
  recipes: z.object(Object.fromEntries(recipeIds.map(id => [id, recipePreferenceSchema.optional()]))).strict().optional(),
}).strict();
export const onboardingRecipeSchema = z.enum(recipeIds);
export const onboardingDecisionSchema = recipePreferenceSchema.pick({ decision: true }).required();
export const onboardingAcknowledgmentSchema = z.object({ presentationId: z.string().uuid() }).strict();
export const onboardingPresentationRequestSchema = z.object({}).strict();

export const settingsPutSchema = z.custom(isPlainObject, 'Expected a settings object').default({});

// Top-level settings that had no validator before the PUT began refusing keys it
// cannot validate. All are tolerant of unknown fields: the stored slice may carry
// fields a newer build wrote, and `overlayParsedSlice` keeps them on a save.
const isValidTimeZone = (zone) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};
export const timezoneSettingSchema = z.string().trim().min(1).max(64).refine(isValidTimeZone, 'Not a valid IANA time zone');
// Theme ids are owned by the client theme catalog; the server only bounds the value.
export const themeSettingSchema = z.string().trim().min(1).max(64);
export const themeModeSettingSchema = z.enum(['manual', 'system']);
// Absent means on: scanlines, vignette, grain and ambient motion are the theme's default look.
export const themeEffectsSettingSchema = z.boolean();

// `settings.mortalloom`: the iCloud store the MortalLoom import reads. `lastImportAt`
// is stamped by the Settings tab after an import, so a save of only `enabled`/`path`
// must leave it alone and a clear travels as null.
export const mortalloomSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  path: z.string().max(1000).optional(),
  lastImportAt: z.string().datetime({ offset: true }).nullable().optional(),
});

// `settings.messages`: the Messages tab's triage/reply pins and templates.
const messagePinSchema = z.object({
  providerId: z.preprocess(emptyToUndefined, providerRefSchema.nullable().optional()),
  model: z.string().max(300).nullable().optional(),
});
export const messagesSettingsSchema = z.object({
  triage: messagePinSchema.optional(),
  reply: messagePinSchema.optional(),
  // Uncapped: templates a prior release accepted at any length must not turn an unrelated edit into a 400.
  replyTemplate: z.string().optional(),
  forwardTemplate: z.string().optional(),
  voiceMode: z.boolean().optional(),
});

/**
 * Overlay a schema's parsed result on the submitted slice so forward-compatible
 * fields the schema strips survive. A field the caller sent as `null` that the
 * schema does not keep (`parsed` has no value for it) is an explicit clear: it
 * becomes `undefined`, which the slice merge treats as "remove this key". A schema
 * that accepts null (a nullable field) keeps the null as its stored value. The
 * rule applies at every depth of a submitted object, so a nested pin cleared with
 * null is removed the same way a top-level key is.
 */
const clearNulledKeys = (raw, parsed, normalized) => {
  for (const [key, value] of Object.entries(raw)) {
    const parsedChild = isPlainObject(parsed) ? parsed[key] : undefined;
    if (value === null && parsedChild === undefined) normalized[key] = undefined;
    // An object the schema strips entirely (a forward-compatible field) is still walked: a null inside it is a clear too.
    else if (isPlainObject(value) && isPlainObject(normalized[key])) clearNulledKeys(value, parsedChild, normalized[key]);
  }
};
export const overlayParsedSlice = (raw, parsed) => {
  const normalized = deepMerge(raw, parsed);
  if (isPlainObject(raw) && isPlainObject(normalized)) clearNulledKeys(raw, parsed, normalized);
  return normalized;
};

export const aiAssignmentUpdateSchema = z.object({
  providerId: z.string().trim().max(200).nullable().optional(),
  model: z.string().trim().max(300).nullable().optional(),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
}).strict();

export const eidoverseRepoSchema = z.object({
  worldsRepoUrl: z.string().trim().max(500).refine(isGitHubRepoUrl, 'Must be a GitHub repository URL'),
  worldsBranch: z.string().trim().max(255).regex(/^[^\u0000-\u001f\u007f]*$/).optional(),
}).strict();
