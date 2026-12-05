/**
 * Media-generation & local-model infrastructure Zod schemas (split out of the retired
 * validation.js catch-all, issue #1831).
 *
 * Covers local-LLM backend management (Ollama / LM Studio), OpenWorld
 * snapshot config/query, media-collection bulk add/remove and media sketch saves.
 */
import { z } from './schema/index.js';
import { isSplashContextWindow, splashModelById } from './splashRuntime.js';
import { PORTS } from './ports.js';
import { LOCAL_TUI_AGENT_BENCHMARK_TARGETS } from './localAgentBenchmarkTargets.js';
import { ASSESSABLE_RUNTIMES } from './localProviderRuntime.js';
import { BENCHMARK_PROFILE, SWEEP_SCOPES } from './localModelAssessment.js';
import { CAPABILITY_TEST_IDS } from './modelCapabilityTests.js';
import { HF_REPO_ID_RE } from './huggingfaceLora.js';
import { isSlotstreamCheckpointId } from './slotstreamModels.js';
import { SPEC_MODEL_ROLES } from './specDecodePresets.js';
import { isLoopbackHostname, parseBrowserOrigin } from './beeperOAuthOrigin.js';
import { ANNOTATION_KINDS, isValidAnnotationKey, MEDIA_COLLECTION_BULK_MAX } from './mediaItemKey.js';

// iMessage ingestion config (#2151) — the `settings.imessage` slice. Sync is OFF
// by default and only reads chat.db when enabled (needs macOS Full Disk Access).
// Validated as a settings slice on PUT /api/settings; service-side DEFAULT_CONFIG
// fills any absent field so an install with no `imessage` key still resolves.
export const imessageConfigSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional()
});

// Signal Desktop ingestion config (#2154) — the `settings.signal` slice. Sync is
// OFF by default and only reads Signal's SQLCipher-encrypted chat DB (via the
// keychain-wrapped key) when enabled. Validated as a settings slice on
// PUT /api/settings; service-side DEFAULT_CONFIG fills any absent field so an
// install with no `signal` key still resolves (default cadence 60min).
export const signalConfigSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional()
});

// Spotify listening-history ingestion config (#2152) — the `settings.spotify`
// slice. Sync is OFF by default and only polls the recently-played API when
// enabled AND the user has completed OAuth (credentials/tokens live under
// data/spotify/, not settings). Validated as a settings slice on
// PUT /api/settings; service-side DEFAULT_CONFIG fills any absent field.
export const spotifyConfigSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional()
});

// YouTube watch-history ingestion config (#2153) — the `settings.youtube` slice.
// The scrape is OFF by default and only reads the signed-in history page in the
// managed browser when enabled. Validated as a settings slice on PUT /api/settings;
// service-side DEFAULT_CONFIG fills any absent field (default cadence ~8h, since
// the history page is day-bucketed) so an install with no `youtube` key resolves.
export const youtubeConfigSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional()
});

// Beeper Desktop bridge ingestion + connection config (#30) — the
// `settings.beeper` slice. Sync is OFF by default and only talks to the local
// Beeper Desktop API (default http://127.0.0.1:23373) when enabled.
// Deliberately excludes `token`/`tokenExpiresAt`: the credential is stored
// AES-256-GCM encrypted in Postgres and written only through the connect routes
// (`beeperPastedTokenSchema` below, #31). This slice's Settings surface may show
// whether a token is configured but must never accept or persist one in
// plaintext. `.strict()` so a client attempting to
// smuggle a token through this generic route 400s instead of the value
// silently reaching disk.
// `baseUrl` is prefixed onto every Beeper API call AND the realtime WebSocket
// URL with `Authorization: Bearer <vault token>` attached (SEC-2) — so a value
// pointed at an attacker-controlled host turns one settings PUT into a
// credential exfiltration (SSRF). Loopback-only by default: `baseUrl` must
// parse as a bare `http(s)` origin (reusing `parseBrowserOrigin`, the same
// "not a path, not a query, not credentials" parser the OAuth redirect-origin
// gate uses) whose hostname is loopback (`isLoopbackHostname`, ditto reused
// rather than duplicated). `allowNonLoopbackBaseUrl` is the explicit opt-in
// for an install that genuinely runs Beeper Desktop elsewhere on the
// network — off by default, so the dangerous posture is never the shipped one.
// Both checks are re-applied inside `normalizeBaseUrl`
// (`server/services/beeper/beeperClient.js`) because `getSettings()` reads
// `settings.json` with no schema re-validation on read, so a hand-edited file
// is a second path to the same value this schema exists to block.
export const beeperSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  baseUrl: z.string().trim().min(1).max(500).optional(),
  attachmentBudgetGb: z.number().min(0.1).max(1000).optional(),
  allowNonLoopbackBaseUrl: z.boolean().optional(),
  // Opt-in real read receipts (#9985): when true, opening a thread also tells
  // Beeper the chat was read. Absent/false = PortOS-local "seen" only.
  sendReadReceipts: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.baseUrl === undefined) return;
  const parsed = parseBrowserOrigin(value.baseUrl);
  if (!parsed) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['baseUrl'],
      message: 'baseUrl must be a bare http(s) origin (scheme, host, optional port — no path, query, or credentials)',
    });
    return;
  }
  if (!isLoopbackHostname(parsed.hostname) && value.allowNonLoopbackBaseUrl !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['baseUrl'],
      message: 'baseUrl must be a loopback origin unless allowNonLoopbackBaseUrl is set',
    });
  }
});

// Beeper connect flow (#31). The token NEVER rides the generic settings route
// (`beeperSettingsSchema` above is `.strict()` with no token field) — it is
// accepted here, on its own dedicated write path, and stored AES-256-GCM
// encrypted in Postgres by `services/beeper/beeperCredentials.js`. The upper bound is
// slack for an opaque bearer of unknown shape, not a claim about its format.
export const beeperPastedTokenSchema = z.object({
  token: z.string().trim().min(1).max(4096),
}).strict();

// The OAuth redirect target Beeper sends the browser back to. `state` is the
// PKCE-flow correlator minted by `startBeeperOAuth`; `code` is single-use. Both
// are validated before anything is looked up, and an authorization-server
// `error` is accepted so the callback can report a user-side denial instead of
// reading as a malformed request.
export const beeperOAuthCallbackSchema = z.object({
  code: z.string().trim().min(1).max(2048).optional(),
  state: z.string().trim().min(1).max(512).optional(),
  error: z.string().trim().max(256).optional(),
}).passthrough();

// The outbound outbox (#36, decided on #8). Two schemas for the two-step send:
// creating the row from the composer body, then sending it.
//
// `confirmFirstContact` is NOT a UI nicety riding on the request — it is the
// gate. The server refuses the first outbound message to a conversation unless
// it is explicitly `true`, so the flag has to survive validation as its own
// field rather than being inferred from anything else in the body. `.strict()`
// on both: an unrecognized field on a send request is a client bug worth a 400,
// not something to ignore on a path that talks to a real person.
export const beeperOutboxCreateSchema = z.object({
  conversationId: z.string().uuid(),
  body: z.string().min(1).max(10000),
}).strict();

export const beeperOutboxSendSchema = z.object({
  confirmFirstContact: z.boolean().optional(),
}).strict();

// The row id in the send path. Validated as a UUID before it reaches a query,
// so a malformed id answers 400 rather than a Postgres cast error rendered as
// a 500 — the same guard `routes/messages.js` puts on its draft ids.
export const beeperOutboxParamsSchema = z.object({
  id: z.string().uuid(),
}).strict();

export const beeperOutboxListSchema = z.object({
  conversationId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();

// === Local LLM backends (Ollama / LM Studio) ===
export const localLlmBackendSchema = z.enum(['ollama', 'lmstudio']);
// modelId is passed positionally to the `lms` CLI (execFile, no shell) — reject
// a leading dash (would be parsed as a flag) and control chars (NUL / newline).
export const localLlmModelIdSchema = z.string().min(1).max(256)
  .refine((v) => !v.startsWith('-'), { message: 'modelId may not start with "-"' })
  .refine((v) => !/[\0\r\n]/.test(v), { message: 'modelId may not contain control characters (NUL, CR, LF)' });
export const localLlmModelTargetSchema = z.object({
  backend: localLlmBackendSchema,
  modelId: localLlmModelIdSchema,
});
export const localLlmInstallSchema = localLlmModelTargetSchema.extend({
  // Re-pull even when the model is already on disk. Needed when a publisher
  // replaces GGUF files in place (e.g. Unsloth Dynamic 3.0) under the same id.
  force: z.boolean().optional(),
});
export const localLlmDeleteSchema = localLlmModelTargetSchema;
// Model security scan (services/modelScan.js): name either a local-LLM install
// id (`hf.co/<repo>:<quant>`, `<repo>@<quant>`) or a Hugging Face repo, with an
// optional quant or file inside it.
export const modelScanRunSchema = z.union([
  localLlmModelTargetSchema.strict(),
  z.object({
    repo: z.string().max(200).regex(HF_REPO_ID_RE),
    quant: z.string().max(64).regex(/^[A-Za-z0-9_.-]+$/).optional(),
    file: z.string().max(400).refine((v) => !v.startsWith('/') && !v.split('/').includes('..') && !/[\0\r\n\\]/.test(v), { message: 'file must be a repo-relative path' }).optional(),
  }).strict(),
]);
export const modelScanDetailQuerySchema = z.object({ key: z.string().min(1).max(300) }).strict();
// Memory-management unload targets Ollama only. Keep model-id validation shared
// because the value reaches Ollama's API and PortOS's unload log line.
export const localLlmUnloadSchema = localLlmModelTargetSchema.extend({ backend: z.literal('ollama') });
const localLlmBooleanQuerySchema = z.enum(['0', '1', 'true', 'false']);
export const localLlmCatalogQuerySchema = z.object({
  backend: localLlmBackendSchema,
  q: z.string().max(160).optional().default(''),
  variants: localLlmBooleanQuerySchema.optional(),
});
export const localLlmLoadedQuerySchema = z.object({ fresh: localLlmBooleanQuerySchema.optional() });
export const manualGuardScanSchema = z.object({
  content: z.string().min(1).max(2_000_000).refine(value => value.trim().length > 0),
}).strict();
export const localLlmSwitchSchema = z.object({ to: localLlmBackendSchema });
// Migrate moves models from the OTHER backend onto `to` (bidirectional, never
// flips the default marker). `mode` picks how the GGUF lands on disk: 'link'
// hardlinks/shares it (default), 'copy' duplicates it.
export const localLlmMigrateSchema = z.object({
  to: localLlmBackendSchema,
  mode: z.enum(['link', 'copy']).optional().default('link'),
});
export const localLlmInstallBackendSchema = z.object({ backend: localLlmBackendSchema });
export const localLlmUpgradeBackendSchema = localLlmInstallBackendSchema.extend({ acknowledgeBusy: z.boolean().optional() });
export const localPersistentMindSetupApplySchema = z.object({
  providerId: z.enum(['ollama', 'splash']).optional(),
  setMindProfile: z.boolean().optional(),
  modelId: z.string().trim().max(200).optional(),
}).strict();
export const localLlmOllamaServiceSchema = z.object({ action: z.enum(['start', 'stop', 'enable', 'disable']) });
// LM Studio's own server has no enable/disable equivalent (the app owns its
// launch-at-login), so this is start/stop only — deliberately NOT reusing the
// Ollama schema, which would accept two actions `lms` cannot perform.
export const localLlmLmStudioServiceSchema = z.object({ action: z.enum(['start', 'stop']) });
// MTPLX launch. Every field is optional: with none of them PortOS serves the
// checkpoint already in MTPLX's cache on the port the shipped provider presets
// point at. `model` is a Hugging Face repo id, which lands in the launch argv.
// These curated runtimes never accept a host, port, executable, or artifact
// override from an HTTP request.
export const managedInklingActionSchema = z.strictObject({});
export const mkserveInstallSchema = z.strictObject({ repair: z.boolean().optional() });
export const managedInklingCancelSchema = z.strictObject({ operationId: z.uuid().optional() });

export const splashContextSchema = z.strictObject({
  contextWindow: z.number().refine(isSplashContextWindow, 'Choose a supported Splash context window'),
});

export const splashModelSchema = z.strictObject({
  model: z.string().refine((id) => splashModelById(id) !== null, 'Choose a supported Splash model'),
});

export const localLlmMtplxStartSchema = z.object({
  port: z.coerce.number().int().min(1).max(65535).optional(),
  // No `host`: MTPLX is a loopback daemon and the manager never puts one on the
  // launch line, so accepting one would only record an endpoint it isn't bound to.
  model: z.string().trim().max(200).regex(
    /^$|^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/,
    'model must be a Hugging Face repo id',
  ).optional().nullable(),
});
// Slotstream launch. Every field is optional: with none of them PortOS serves
// the first cached checkpoint on the dedicated loopback port. `memoryGb` is the
// explicit cache-size cap persisted on the saved launch line; absent = auto.
export const localLlmSlotstreamStartSchema = z.object({
  port: z.coerce.number().int().min(1).max(65535).optional(),
  model: z.string().trim().max(300).optional().nullable(),
  memoryGb: z.coerce.number().min(6).max(512).optional().nullable(),
});
// A checkpoint download. `model` is a curated catalog id (`qwen3-30b-a3b-4bit`)
// or a Hugging Face repo id — the service resolves which, and refuses anything
// that is neither. Unlike a start, this one field is never optional: PortOS has
// no "download whatever" default for a transfer this size.
const slotstreamModelSchema = z.string().trim().min(1).max(200);
export const localLlmSlotstreamDownloadSchema = z.object({ model: slotstreamModelSchema });
export const localLlmSlotstreamRemoveSchema = z.object({
  model: z.string().refine(isSlotstreamCheckpointId, 'model must be a checkpoint directory name'),
});
// MTPLX model catalog. `mtplx forge discover` is upstream's own index of
// MTPLX-branded MTP checkpoints; an empty query means its default listing.
export const localLlmMtplxSearchSchema = z.object({
  query: z.string().trim().max(200).optional().default(''),
  limit: z.coerce.number().int().min(1).max(100).optional().default(24),
  offset: z.coerce.number().int().min(0).max(10000).optional().default(0),
});
// A checkpoint download. `model` omitted means MTPLX's own verified default —
// the same one the provider-readiness checklist pulls — so the two surfaces
// cannot fetch different weights. A named model must be a Hugging Face repo id.
const mtplxRepoIdSchema = z.string().trim().min(1).max(200).regex(
  HF_REPO_ID_RE,
  'model must be a Hugging Face repo id (owner/name)',
);
export const localLlmMtplxPullSchema = z.object({
  model: mtplxRepoIdSchema.optional().nullable(),
});
// Removal always names a checkpoint — there is no "remove whatever is cached".
export const localLlmMtplxRemoveSchema = z.object({ model: mtplxRepoIdSchema });
// Start llama-server with PortOS (replays the last explicit launch line at boot).
export const localLlmLlamaAutoStartSchema = z.object({ enabled: z.boolean() }).strict();
export const localLlmLlamaServerStartSchema = z.object({
  model: z.string().trim().min(1).max(500),
  draftModel: z.string().trim().max(500).optional().nullable(),
  // llama.cpp's multimodal projector sidecar (`--mmproj`). Optional and shaped
  // like the drafter path: empty/absent means the launch is text-only, which is
  // exactly the line every pre-#7611 PortOS produced.
  projector: z.string().trim().max(500).optional().nullable(),
  // A comma-separated list of llama.cpp `--spec-type` implementations
  // (`ngram-map-k`, `draft-dflash,ngram-map-k`). Free vocabulary on purpose —
  // fork builds ship their own — but shaped, since it lands in the launch argv.
  // Empty is allowed and means "no speculative decoding".
  specType: z.string().trim().max(100).regex(
    /^$|^[A-Za-z0-9._-]+(?:\s*,\s*[A-Za-z0-9._-]+)*$/,
    'specType must be a comma-separated list of llama.cpp spec-type names',
  ).optional().default('draft-dflash'),
  port: z.coerce.number().int().min(1).max(65535).optional().default(PORTS.LLAMA_SERVER),
  host: z.string().trim().max(100).optional().default('127.0.0.1'),
  ctxSize: z.coerce.number().int().min(512).max(1048576).optional().default(32768),
  nGpuLayers: z.coerce.number().int().min(0).max(999).optional().default(99),
  alias: z.string().trim().max(100).optional().default('dflash'),
  // PortOS-opinionated, unlike the tuning flags below: llama-server's own
  // default is often 4 slots, which divides `--ctx-size` and spends VRAM on
  // unused batch buffers. A TUI agent is one long session, so 1 is the pin.
  parallel: z.coerce.number().int().min(1).max(16).optional().default(1),
  // Tuning flags. Every one defaults to null = NOT SET, so the flag is left off
  // the launch line and llama.cpp applies its own default — a numeric default
  // here would silently pin a value the user never chose. Ranges mirror
  // `lib/localModelTuning.js`; keep them in lockstep.
  batchSize: z.coerce.number().int().min(1).max(8192).optional().nullable().default(null),
  ubatchSize: z.coerce.number().int().min(1).max(8192).optional().nullable().default(null),
  threads: z.coerce.number().int().min(1).max(256).optional().nullable().default(null),
  flashAttn: z.boolean().optional().default(false),
  cacheTypeK: z.enum(['f16', 'q8_0', 'q4_0']).optional().nullable().default(null),
  cacheTypeV: z.enum(['f16', 'q8_0', 'q4_0']).optional().nullable().default(null),
  draftMax: z.coerce.number().int().min(0).max(64).optional().nullable().default(null),
});
// Speculative-decoding weight download: which curated preset, and which of its
// weights. Both are enum-ish server-owned ids — no path or repo ever arrives
// from the client, so a request can only ever write to a curated `models/` file.
// The role list comes from `specDecodePresets.js` rather than a literal here, so
// a role added to the launcher's vocabulary cannot be rejected at the route by a
// copy nobody updated.
export const localLlmSpecModelDownloadSchema = z.object({
  presetId: z.string().trim().min(1).max(100),
  role: z.enum(SPEC_MODEL_ROLES),
});
// Confirm-step disk preflight for a weight download. Discriminated on `kind`
// so the server resolves dest + expected size — the client never supplies a
// path. `insufficient` is returned as a verdict, not thrown, so the confirm
// UI can disable the button instead of toasting a failure the user hasn't
// committed to yet. The download endpoints still throw DISK_INSUFFICIENT.
export const localLlmDownloadPreflightSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('spec-decode'),
    presetId: z.string().trim().min(1).max(100),
    role: z.enum(SPEC_MODEL_ROLES),
  }),
  z.object({
    kind: z.literal('mtplx'),
    model: mtplxRepoIdSchema.optional().nullable(),
  }),
  z.object({
    kind: z.literal('slotstream'),
    model: slotstreamModelSchema,
  }),
  z.object({
    kind: z.literal('install'),
    backend: localLlmBackendSchema,
    modelId: localLlmModelIdSchema,
  }),
]);
export const localLlmHuggingFaceSearchSchema = z.object({
  backend: localLlmBackendSchema,
  q: z.string().max(160).optional().default(''),
  category: z.string().max(40).optional().default('all'),
  limit: z.coerce.number().int().min(1).max(30).optional().default(12),
});
export const localLlmPlaygroundOptionsSchema = z.object({
  systemPrompt: z.string().max(8000).optional().default(''),
  temperature: z.coerce.number().min(0).max(2).optional().default(0.3),
  maxTokens: z.coerce.number().int().min(1).max(8192).optional().default(1000),
  timeoutMs: z.coerce.number().int().min(1000).max(600000).optional().default(300000),
});
// Assessments reach EVERY local runtime PortOS can talk to, not just the two it
// installs models for — llama.cpp, MTPLX, and vLLM are bare OpenAI-compatible
// daemons with no PortOS-side catalog. `localLlmBackendSchema` stays narrow
// because install/delete/migrate genuinely only work on the managed pair.
export const localLlmRuntimeSchema = z.enum(ASSESSABLE_RUNTIMES);
// The Playground targets every runtime Assessments can reach; install/delete/switch keep the narrow managed pair.
export const localLlmTestSchema = localLlmPlaygroundOptionsSchema.extend({
  backend: localLlmRuntimeSchema,
  modelId: localLlmModelIdSchema,
  prompt: z.string().trim().min(1).max(50000),
});
// Tuning knobs are validated for SHAPE only (a flat map of scalars). Which keys
// a runtime accepts, and their ranges, live in `lib/localModelTuning.js` — one
// catalog, applied by `normalizeTuning`, rather than a Zod copy that would drift
// from it. Unknown keys are dropped there, so a bogus key cannot reach a launch
// line.
export const localLlmTuningSchema = z.record(
  z.string().max(64),
  z.union([z.number(), z.boolean(), z.string().max(64)])
).optional();
// Measured local-model assessment (server/services/localModelAssessments.js). One
// request runs ONE model across up to 5 nominal context sizes; the cap keeps a
// single user click from turning into an unbounded, minutes-long provider job.
// 131072 is the largest context any shipped local model advertises.
export const localLlmAssessmentRunSchema = z.object({
  backend: localLlmRuntimeSchema,
  modelId: localLlmModelIdSchema,
  contextTokens: z.array(z.coerce.number().int().min(64).max(131072)).min(1).max(5).optional(),
  tuning: localLlmTuningSchema,
});
// "Measure everything" — one request, one server-side queue, hours of provider
// work. The scope decides WHICH models (see `selectSweepTargets`); the target
// list itself is derived server-side rather than sent, so a client can't ask for
// an arbitrary batch of models.
// A TUNING sweep names one model and sets `tunings: true`; the grid itself is
// derived server-side (`tuningGridFor`) rather than sent, for the same reason
// the model list is — a client must not be able to ask for an arbitrary batch of
// provider calls. There is deliberately no wire knob for the grid SIZE either:
// the consent gate names its count from the report's grid, so a request that
// could shrink the grid would run a different number than the one the user
// agreed to.
export const localLlmAssessmentSweepSchema = z.object({
  scope: z.enum(SWEEP_SCOPES).optional().default('unmeasured'),
  contextTokens: z.array(z.coerce.number().int().min(64).max(131072)).min(1).max(5).optional(),
  backend: localLlmRuntimeSchema.optional(),
  modelId: localLlmModelIdSchema.optional(),
  tunings: z.boolean().optional().default(false),
}).refine((v) => Boolean(v.backend) === Boolean(v.modelId), {
  // Half a model reference would silently fall back to the scope and measure
  // every installed model — hours of work nobody asked for.
  message: 'backend and modelId must be given together',
  path: ['modelId'],
});
// Side-by-side benchmark: the user's picked models, each under the fixed `BENCHMARK_PROFILE`.
// The model list and a run count from `runOptions` travel; prompt size and output budget are
// server-fixed so the generations the consent gate names are the ones that run. The caps bound
// one click's work.
export const localLlmAssessmentBenchmarkSchema = z.object({
  runs: z.number().int().refine((runs) => BENCHMARK_PROFILE.runOptions.includes(runs), {
    message: `runs must be one of ${BENCHMARK_PROFILE.runOptions.join(', ')}`,
  }).optional(),
  models: z.array(z.object({ backend: localLlmRuntimeSchema, modelId: localLlmModelIdSchema }))
    .min(BENCHMARK_PROFILE.minModels).max(BENCHMARK_PROFILE.maxModels)
    .refine((models) => new Set(models.map((m) => `${m.backend}:${m.modelId}`)).size === models.length, {
      message: 'each model may appear only once',
    }),
});
export const localLlmAssessmentIntentSchema = z.object({
  intent: z.enum(['balanced', 'smartest', 'fastest', 'lightweight']).optional().default('balanced'),
});
// One explicit local-TUI task. The service restricts execution to the
// configured local runtime presets and checks MTPLX cache membership.
export const localLlmAgentBenchmarkSchema = z.object({
  backend: z.enum(Object.keys(LOCAL_TUI_AGENT_BENCHMARK_TARGETS)),
  modelId: localLlmModelIdSchema,
  timeoutMs: z.coerce.number().int().min(10000).max(600000).optional().default(600000),
});
// `tuningKey` identifies WHICH measurement of a model to drop — several can now
// coexist, one per tuning. Absent/'' targets the backend-defaults record, which
// is exactly what a pre-tuning client sends.
export const localLlmAssessmentDeleteSchema = z.object({
  backend: localLlmRuntimeSchema,
  modelId: localLlmModelIdSchema,
  tuningKey: z.string().max(500).optional().default(''),
});

// Capability tests (server/services/modelCapabilityTests.js). One request runs
// ONE test against ONE model — deliberately not a batch. A capability run is a
// manual act with a consent gate in front of it, and an endpoint that could
// accept a list of models would turn one click into an unbounded, hours-long
// sequence of provider calls the gate never named.
//
// `testId` is validated against the shipped catalog rather than as free text:
// the id selects which runner executes, so an unknown one must be a 400 at the
// edge, not a lookup miss deep in the service.
export const localLlmCapabilityTestSchema = z.object({
  backend: localLlmRuntimeSchema,
  modelId: localLlmModelIdSchema,
  testId: z.enum(CAPABILITY_TEST_IDS),
});
// Run, read-one and delete all name exactly one model+test pairing, so they
// share a schema rather than three copies that could drift apart.
export const localLlmCapabilityTestRunSchema = localLlmCapabilityTestSchema;
export const localLlmCapabilityTestDeleteSchema = localLlmCapabilityTestSchema;

export const localLlmCompareSchema = z.object({
  mode: z.enum(['round-robin', 'parallel']).optional().default('round-robin'),
  prompt: z.string().trim().min(1).max(50000),
  targets: z.array(z.object({
    backend: localLlmRuntimeSchema,
    modelId: localLlmModelIdSchema,
  })).min(1).max(6),
  options: localLlmPlaygroundOptionsSchema.optional().default({}),
});

// =============================================================================
// MEDIA COLLECTIONS — join collections and bulk add/remove items
// =============================================================================

export const mediaCollectionJoinSchema = (nameMaxLength) => z.object({
  name: z.string().trim().min(1).max(nameMaxLength),
  collectionIds: z.array(z.string().min(1).max(128)).min(2),
  // Default merges: the other selected collections are retired into the result.
  keepOriginals: z.boolean().optional(),
}).strict();

// `ref` rules mirror server/services/mediaCollections/collectionStore.js#sanitizeItem: ":"
// is the API key separator (`<kind>:<ref>` split on first ":"), so a ref
// containing one would be unaddressable for DELETE/coverKey lookups.
const mediaCollectionItemSchema = z.object({
  kind: z.enum(['image', 'video']),
  ref: z.string().trim().min(1).max(500).refine((s) => !s.includes(':'), {
    message: 'ref may not contain ":"',
  }),
}).strict();

// Remove keys are `<kind>:<ref>` strings the client already addresses items
// by — kept loose here (length cap only) because invalid keys are silently
// ignored by the service. Strict validation would force the client to filter
// stale selections itself.
const mediaCollectionRemoveKeySchema = z.string().min(3).max(520);

// Bulk endpoint: { add?, remove? } — at least one of the two arrays must be
// non-empty so a no-op call surfaces as a 400 instead of an opaque success.
export const mediaCollectionBulkItemsSchema = z.object({
  add: z.array(mediaCollectionItemSchema).max(MEDIA_COLLECTION_BULK_MAX).optional(),
  remove: z.array(mediaCollectionRemoveKeySchema).max(MEDIA_COLLECTION_BULK_MAX).optional(),
}).strict().refine(
  (d) => (Array.isArray(d.add) && d.add.length > 0) || (Array.isArray(d.remove) && d.remove.length > 0),
  { message: 'bulk update requires at least one item in add or remove' },
);

// Bounded, machine-local Beeper view preferences; filters query the mirror.
export const beeperScopeInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  filters: z.object({
    network: z.string().trim().min(1).max(200).optional(),
    archived: z.boolean().optional(),
    lowPriority: z.boolean().optional(),
    snoozed: z.boolean().optional(),
    unreadOnly: z.boolean().optional(),
    search: z.string().trim().max(200).optional(),
  }).strict(),
}).strict();
export const beeperSavedScopesSchema = z.array(beeperScopeInputSchema.extend({
  id: z.string().uuid(),
})).max(50);

// Vector strokes drawn over a generated image. Points are stored in the
// image's natural-pixel space so they restore exactly regardless of the
// display size (see AnnotationCanvas.jsx). The service (mediaSketches.js)
// re-sanitizes + clamps beyond this schema; the Zod layer rejects the
// obviously-malformed shapes early with a 400.
const sketchPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite()
});

const sketchStrokeSchema = z.object({
  mode: z.enum(['draw', 'erase']).optional(),
  color: z.string().max(32).optional(),
  size: z.number().positive().max(512).optional(),
  points: z.array(sketchPointSchema).min(1).max(20000)
});

export const mediaSketchSaveSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  strokes: z.array(sketchStrokeSchema).max(5000),
  // Flattened raster (image + strokes) as a PNG data URL. Optional so a caller
  // can persist just the vector layer; the service decodes + stores the bytes.
  png: z.string().startsWith('data:image/png;base64,').optional()
});

// GET /api/media/annotations accepts one key or a repeated keys query param.
const annotationKeySchema = z.string().refine(isValidAnnotationKey, 'Invalid annotation key');
export const mediaAnnotationsQuerySchema = z.object({
  kind: z.enum(ANNOTATION_KINDS).optional(),
  keys: z.union([
    annotationKeySchema.transform(key => [key]),
    z.array(annotationKeySchema).min(1).max(100),
  ]).optional(),
});

// POST /api/media/collections/:id/primary
export const mediaCollectionPrimarySchema = z.object({
  instanceId: z.string().trim().min(1).max(128),
}).strict();

// Validation schemas
export const startMediaSchema = z.object({
  videoDeviceId: z.string().optional(),
  audioDeviceId: z.string().optional(),
  video: z.boolean().default(true),
  audio: z.boolean().default(true)
});
