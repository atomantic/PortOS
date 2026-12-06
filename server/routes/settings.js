import { saveCredential } from '../services/credentialWriter.js';
import { Router } from '../lib/http/index.js';
import {
  settingsPutSchema, onboardingDecisionSchema, onboardingRecipeSchema, onboardingPresentationRequestSchema, onboardingAcknowledgmentSchema, recoveryCoverageSchema,
  aiAssignmentUpdateSchema,
  eidoverseRepoSchema,
  overlayParsedSlice,
} from '../lib/settingsValidation.js';
import { settingsSlicePatchSchema, SETTINGS_SLICE_VALIDATORS, isKnownSettingsRoot } from '../lib/settingsSlices.js';
import { emitToOperators } from '../services/socketIo.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { SETUP_RECIPES } from '../lib/setupRecipes.js';
import { getSettings, updateSettingsWith, reserveSetupPresentation, acknowledgeSetupPresentation, setSetupRecipeDecision, setRecoveryCoverage } from '../services/settings.js';
import { getAiAssignments, updateAiAssignment } from '../services/aiAssignments.js';
import { assertAutofixerProvider } from '../services/provider/autofixerProvider.js';
import { saveSubscriptionCosts } from '../services/subscriptionCosts.js';
import { savePlanTiers } from '../services/subscriptions.js';
import { saveApiBilledInstanceIds } from '../services/usage/usageFleetBilling.js';
import {
  setCodexParallelLimit,
  syncParallelLimits,
  CODEX_PARALLEL_MIN,
  CODEX_PARALLEL_MAX,
  CODEX_PARALLEL_DEFAULT,
} from '../services/mediaJobQueue/index.js';
import { assertMediaRoutingConfig } from '../services/federatedMedia/routingPolicy.js';
import { assertConfiguredEidoverseInstalled, getInstanceFeatures, updateEidoverseWorldsRepo, updateEidoverseWorldsSource, updateInstanceFeature, updateInstanceFeatureGroup } from '../services/instanceFeatures.js';
import { getCredentialInventory } from '../services/credentialInventory.js';
import { installEidoverse } from '../services/eidoverse/eidoverse.js';
import { ensureEidoverseHost } from '../services/eidoverse/eidoverseHost.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { isAllowedPython } from '../lib/pythonSetup.js';
import { CLOUD_IMAGE_GEN_MODES, CLOUD_VIDEO_GEN_MODES, HOSTED_MEDIA_BACKENDS, IMAGE_GEN_MODE } from '../lib/generationModes.js';
import { isPlainObject } from '../lib/objects.js';
import { resolveBackupConfig } from '../lib/backupConfig.js';
import { storableAutoUpdateConfig, storableSoftwareAutoMaintenanceConfig } from '../lib/sharedSchemas.js';
import { DEFAULT_UNTRUSTED_CONTENT_POLICY } from '../lib/untrustedContent.js';
import { validateRequest } from '../lib/validateRequest.js';
import { namedOrchestrationProfileSchema } from '../lib/cos/cosValidation.js';
import { privateCredentialParamsSchema, privateCredentialInputSchemaFor } from '../lib/providerValidation.js';
import {
  instanceFeatureIdSchema, instanceFeatureUpdateSchema, instanceFeatureGroupIdSchema, instanceFeatureGroupUpdateSchema
} from '../lib/instanceSettingsValidation.js';
import { logEidoverseStartupDeferred } from '../lib/eidoverse/eidoverseStartupLog.js';

const router = Router();

// Server-authoritative bounds the client UI can render directly so the form
// clamp never drifts away from what the queue actually enforces. Stitched
// under `imageGen.codex.parallelLimitBounds` since that's where the field
// the bounds describe lives.
const PARALLEL_BOUNDS = Object.freeze({
  min: CODEX_PARALLEL_MIN,
  max: CODEX_PARALLEL_MAX,
  default: CODEX_PARALLEL_DEFAULT,
});
const LOCAL_PARALLEL_BOUNDS = Object.freeze({
  min: 1,
  max: 1,
  default: 1,
  memoryGoverned: true,
  description: 'Local model lanes stay at their memory-governed limit (1 render at a time).',
});

// Backends whose settings slice carries a render-lane parallelLimitBounds
// decoration. imageGen.codex is always decorated (even when absent); the rest
// only when the stored slice exists. `local` uses the memory-governed bounds.
const IMAGE_GEN_BOUNDED_BACKENDS = CLOUD_IMAGE_GEN_MODES.filter(mode => mode !== IMAGE_GEN_MODE.CODEX);

// Backends whose `videoGen.<backend>.apiKey` is write-only (#8997): redacted on
// read and re-injected on write when the incoming slice omits it.
const VIDEO_GEN_API_KEY_BACKENDS = [
  ...HOSTED_MEDIA_BACKENDS.filter(({ video, credentialId }) => video && credentialId).map(({ id }) => id),
  'topaz',
];

const withParallelBounds = (parent, backends) => {
  const out = { ...parent };
  for (const backend of backends) {
    if (parent?.[backend]) out[backend] = { ...parent[backend], parallelLimitBounds: PARALLEL_BOUNDS };
  }
  if (parent?.local) out.local = { ...parent.local, parallelLimitBounds: LOCAL_PARALLEL_BOUNDS };
  return out;
};

const decorateBounds = (settings) => ({
  ...settings,
  // Spread the stored slice first: a field this response does not default (actor presets) must come back exactly as saved,
  // or the panel that edits it shows nothing after a reload.
  untrustedContent: {
    ...settings.untrustedContent,
    scopeAdherenceEnabled: settings.untrustedContent?.scopeAdherenceEnabled !== false,
    defaults: { ...DEFAULT_UNTRUSTED_CONTENT_POLICY, ...settings.untrustedContent?.defaults },
    sources: settings.untrustedContent?.sources || {},
  },
  imageGen: {
    ...withParallelBounds(settings.imageGen, IMAGE_GEN_BOUNDED_BACKENDS),
    codex: {
      ...(settings.imageGen?.codex || {}),
      parallelLimitBounds: PARALLEL_BOUNDS,
    },
  },
  ...(settings.videoGen ? { videoGen: withParallelBounds(settings.videoGen, CLOUD_VIDEO_GEN_MODES) } : {}),
});

// Third-party API tokens that live OUTSIDE the `secrets.*` hierarchy but must
// never be echoed to the client (#1821). The Settings UI reads only their
// *presence* from dedicated status routes (`GET /api/image-gen/setup/hf-token-
// status`, `GET /api/loras/auth/civitai` → `hasKey`), never the raw value here,
// so stripping them is non-breaking. Sibling fields under each parent are
// preserved; arrays are left untouched (a legacy/malformed `civitai: ['x']`
// must not be spread into `{ '0': 'x' }`).
const redactExternalTokens = (settings) => {
  const next = { ...settings };
  if (isPlainObject(next.imageGen)) {
    const { hfToken, ...rest } = next.imageGen;
    next.imageGen = rest;
  }
  if (isPlainObject(next.civitai)) {
    const { apiKey, ...rest } = next.civitai;
    next.civitai = rest;
  }
  // Beeper access token (#30/#31) — write-only, same posture as
  // imageGen.hfToken / civitai.apiKey above. Since #31 the live credential is
  // AES-256-GCM in `beeper_credentials`, not here; this strip covers the LEGACY
  // plaintext field, which `beeperCredentials.resolveBeeperToken` still reads as
  // a fallback for an install that hand-edited one. Nothing writes it, and it
  // must never be echoed back to the client on a settings GET.
  if (isPlainObject(next.beeper)) {
    const { token, ...rest } = next.beeper;
    next.beeper = rest;
  }
  // fal.ai / reactor.inc video keys (#8997) — same write-only posture, but
  // nested one level deeper (`videoGen.fal.apiKey` / `videoGen.reactor.apiKey`),
  // since `hydratePrivateKeys` re-injects them into `settings.videoGen` on
  // every read (privateKeyStore.js). The Settings UI reads only presence, via
  // GET /api/settings/credentials.
  if (isPlainObject(next.videoGen)) {
    const videoGen = { ...next.videoGen };
    for (const backend of VIDEO_GEN_API_KEY_BACKENDS) {
      if (isPlainObject(videoGen[backend])) {
        const { apiKey, ...rest } = videoGen[backend];
        videoGen[backend] = rest;
      }
    }
    next.videoGen = videoGen;
  }
  return next;
};

// Write-only tokens two levels down (`videoGen.<backend>.apiKey`, #8997) that
// the one-level slice merge cannot keep: an incoming `videoGen.fal` object
// replaces the stored `fal` as a value, so the key — redacted out of GET and
// owned by the credential routes — is re-injected when the incoming backend
// object omits it. (A key one level down, `imageGen.hfToken`, `civitai.apiKey`
// and the legacy `beeper.token`, survives the slice merge itself.)
const preserveExternallyOwnedKeys = (next, current) => {
  const incomingParent = next.videoGen;
  if (!isPlainObject(incomingParent)) return next;
  for (const backend of VIDEO_GEN_API_KEY_BACKENDS) {
    const incoming = incomingParent[backend];
    const stored = current?.videoGen?.[backend]?.apiKey;
    if (!isPlainObject(incoming) || 'apiKey' in incoming || stored === undefined) continue;
    next.videoGen = { ...next.videoGen, [backend]: { ...incoming, apiKey: stored } };
  }
  return next;
};

// The backup slice is stored sparsely, so every response projects the EFFECTIVE
// schedule (`server/lib/backupConfig.js`) over the stored values. Without this the
// Settings screen had to guess what an omitted `enabled`/`cronExpression` meant,
// guessed the opposite of the scheduler, and then saved its guess back — silently
// cancelling a destination-only install's nightly backup (#6632). The stored keys
// stay sparse on disk; only the transport carries the resolved view.
const projectEffectiveBackup = (safe) => {
  const effective = resolveBackupConfig(safe.backup);
  return {
    ...safe,
    backup: {
      ...safe.backup,
      destPath: effective.destPath,
      enabled: effective.enabled,
      cronExpression: effective.cronExpression,
      retentionCount: effective.retentionCount
    }
  };
};

// Same reasoning for the auto-update slice: an install that only ticked the
// checkbox stores `{ enabled: true }`, and the Update tab would otherwise have to
// re-derive what an omitted channel/interval means — the mistake #6632 made for
// the backup schedule. The resolver is the scheduler's own.
const projectEffectiveAutoUpdate = (safe) => ({
  ...safe,
  autoUpdate: { ...safe.autoUpdate, ...storableAutoUpdateConfig(safe.autoUpdate) },
});

const projectEffectiveSoftwareAutoMaintenance = (safe) => ({
  ...safe,
  softwareAutoMaintenance: {
    ...safe.softwareAutoMaintenance,
    ...storableSoftwareAutoMaintenanceConfig(safe.softwareAutoMaintenance),
  },
});

// Single sanitizer every settings response (GET load + PUT save) runs through,
// so a leak can't reappear on one path after being closed on the other: strip
// the top-level `secrets` hierarchy, redact external tokens (#1821), decorate
// server-authoritative bounds, then resolve the sparse backup schedule.
const sanitizeSettingsForResponse = (settings) => {
  // The reservation settings are read through the operator-only system route.
  const { secrets, gpuQuietHours: _ignoredGpuQuietHours, ...safe } = settings;
  return projectEffectiveSoftwareAutoMaintenance(projectEffectiveAutoUpdate(projectEffectiveBackup(decorateBounds(redactExternalTokens(safe)))));
};

// GET /api/settings
router.get('/', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  res.json(sanitizeSettingsForResponse(settings));
}));

// GET /api/settings/media-share-candidates
// The local image/video models this instance COULD share as a federated media
// provider, so the Sharing tab can offer them. The peer-facing status endpoint
// can't answer this: it only ever describes already-allowlisted models, which
// is the chicken-and-egg that left imageModels/videoModels unconfigurable.
// Deliberately local-only (this is unshared local model inventory, which no
// peer should read) — it lives here, behind the normal /api/* auth gate,
// rather than on /api/federation/media/v1.
router.get('/media-share-candidates', asyncHandler(async (_req, res) => {
  const { listLocalMediaShareCandidates } = await import('../services/federatedMediaProvider.js');
  res.json(await listLocalMediaShareCandidates());
}));

// GET /api/settings/ai-assignments
router.get('/ai-assignments', asyncHandler(async (_req, res) => {
  res.json(await getAiAssignments());
}));

// GET /api/settings/features
router.get('/features', asyncHandler(async (_req, res) => {
  res.json(await getInstanceFeatures());
}));

// GET /api/settings/credentials
// Presence + source only. Supported integrations have a separate write-only setter.
router.get('/credentials', asyncHandler(async (_req, res) => {
  res.json(await getCredentialInventory());
}));

// Write-only, allowlisted integration credentials; no generic secrets access.
router.put('/credentials/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(privateCredentialParamsSchema, req.params);
  const { value } = validateRequest(privateCredentialInputSchemaFor(id), req.body);
  await saveCredential(id, value);
  const inventory = await getCredentialInventory();
  res.json(inventory.credentials.find(item => item.id === id));
}));

// POST /api/settings/features/eidoverse/install
// Explicit consent boundary: no Eidoverse checkout or dependency install occurs
// until the user presses Install in Settings > Features.
router.post('/features/eidoverse/install', asyncHandler(async (req, res) => {
  const { worldsRepoUrl, worldsBranch } = validateRequest(eidoverseRepoSchema, req.body || {});
  const normalizedRepoUrl = await updateEidoverseWorldsRepo(worldsRepoUrl, worldsBranch);
  await installEidoverse({ worldsRepoUrl: normalizedRepoUrl, ...(worldsBranch !== undefined ? { worldsBranch } : {}) });
  res.status(201).json(await updateInstanceFeature('eidoverse', true));
}));

// PUT /api/settings/features/eidoverse/source
// Update the origin and optional runtime branch in place. Branch switches
// require a clean checkout; future app updates honor the selected branch.
router.put('/features/eidoverse/source', asyncHandler(async (req, res) => {
  const { worldsRepoUrl, worldsBranch } = validateRequest(eidoverseRepoSchema, req.body || {});
  await updateEidoverseWorldsSource(worldsRepoUrl, worldsBranch);
  res.json(await getInstanceFeatures());
}));

// POST /api/settings/features/eidoverse/host
// Lazily opens PortOS's TLS/WebSocket bridge. The external runtime stays a
// separately managed app; this listener only makes its existing web UI safe to
// embed when PortOS itself was opened over HTTPS.
router.post('/features/eidoverse/host', asyncHandler(async (_req, res) => {
  await assertConfiguredEidoverseInstalled();
  res.json(await ensureEidoverseHost());
}));

// The Beeper sweep scheduler and its realtime transport arm on the instance
// feature plus a stored token, and that gate used to be read at boot only — so
// turning the feature on left realtime down and no sweep registered until the
// next restart (fork issue #1, final live pass). Reconciling here closes that
// half; the credential paths close the other. Beeper sits in the `comms` group,
// so the group toggle moves the same gate — and so does the general settings
// PUT below, when it flips the user's own `settings.beeper.enabled` sync
// toggle: that save used to persist silently and never reach
// `startBeeperScheduler()` until a restart.
//
// Imported lazily inside the handler: a feature toggle is a rare path, and the
// arming module reaches the whole Beeper service graph (`ws` included), which
// has no business loading with every settings request.
const BEEPER_FEATURE_GROUP = 'comms';
async function reconcileBeeperArming(reason, options = {}) {
  const { reconcileBeeperIngestion } = await import('../services/beeper/beeperArming.js');
  // The flag is already persisted, so a reconcile failure must not turn a saved
  // toggle into a 500.
  await reconcileBeeperIngestion({ reason, ...options })
    .catch((err) => console.error(`❌ Beeper ingestion reconcile (${reason}) failed: ${err.message}`));
}

// The iTerm2 bridge connects only while its feature is on (#8114): turning it
// off must drop the connection now, and turning it on must serve an already-
// open iTerm2 view without a restart. Same persisted-flag rule as above.
async function reconcileItermOnToggle() {
  const { reconcileItermBridge } = await import('../services/itermBridge.js');
  await reconcileItermBridge({ reason: 'feature-toggle' })
    .catch((err) => console.error(`❌ iTerm2 bridge reconcile (feature-toggle) failed: ${err.message}`));
}

// Docker containment owns a shared egress network and per-run containers,
// networks and volumes (#12844): turning it on verifies the engine and sweeps
// orphans, turning it off cancels live runs and removes everything — now, not
// at the next restart. Same persisted-flag rule as above.
async function reconcileDockerContainmentOnToggle(enabled) {
  const { reconcileDockerContainment } = await import('../services/dockerContainment.js');
  await reconcileDockerContainment({ enabled, reason: 'feature-toggle' })
    .catch((err) => console.error(`❌ Docker containment reconcile (feature-toggle) failed: ${err.message}`));
}

// An interval-only Beeper save (no `enabled` flip) used to take effect only
// at the next process restart: the registered event's `intervalMs` is read
// once, at `schedule()` time (`createSettingsGatedScheduler.js`), and
// `startBeeperScheduler()` deliberately no-ops once `beeper-sync` is already
// registered (fork issue #79). `restartBeeperScheduler()` is the fix — cancel
// and register fresh, which reads `getBeeperSyncConfig()` again and picks up
// whatever interval was just persisted. Lazily imported for the same reason
// `reconcileBeeperArming` above is: this is a rare save, and the scheduler
// module reaches the whole Beeper service graph.
async function restartBeeperSchedulerForIntervalChange(reason) {
  const { restartBeeperScheduler } = await import('../services/beeper/beeperScheduler.js');
  await restartBeeperScheduler()
    .catch((err) => console.error(`❌ Beeper scheduler restart (${reason}) failed: ${err.message}`));
}

// PUT /api/settings/features/:featureId
// `enabled` is nullable: null clears a grouped feature's override back to
// "inherit" (see instanceFeatureUpdateSchema and updateInstanceFeature).
router.put('/features/:featureId', asyncHandler(async (req, res) => {
  const featureId = validateRequest(instanceFeatureIdSchema, req.params.featureId);
  const { enabled } = validateRequest(instanceFeatureUpdateSchema, req.body || {});
  const result = await updateInstanceFeature(featureId, enabled);
  if (featureId === 'beeper') await reconcileBeeperArming('feature-toggle');
  if (featureId === 'iterm') await reconcileItermOnToggle();
  if (featureId === 'docker-containment') {
    await reconcileDockerContainmentOnToggle(result.features.find((feature) => feature.id === 'docker-containment')?.enabled === true);
  }
  res.json(result);
}));

// PUT /api/settings/features/groups/:groupId (#40)
router.put('/features/groups/:groupId', asyncHandler(async (req, res) => {
  const groupId = validateRequest(instanceFeatureGroupIdSchema, req.params.groupId);
  const { enabled } = validateRequest(instanceFeatureGroupUpdateSchema, req.body || {});
  const result = await updateInstanceFeatureGroup(groupId, enabled);
  if (groupId === BEEPER_FEATURE_GROUP) await reconcileBeeperArming('feature-group-toggle');
  res.json(result);
}));

// PUT /api/settings/ai-assignments/:id
router.put('/ai-assignments/:id', asyncHandler(async (req, res) => {
  const payload = validateRequest(aiAssignmentUpdateSchema, req.body || {});
  res.json(await updateAiAssignment(req.params.id, payload));
}));

// GET /api/settings/orchestration-profiles
router.get('/orchestration-profiles', asyncHandler(async (_req, res) => {
  const { getOrchestrationProfiles } = await import('../services/orchestrationProfiles.js');
  res.json(await getOrchestrationProfiles());
}));

// POST /api/settings/orchestration-profiles
router.post('/orchestration-profiles', asyncHandler(async (req, res) => {
  const { saveOrchestrationProfile } = await import('../services/orchestrationProfiles.js');
  const payload = validateRequest(namedOrchestrationProfileSchema, req.body || {});
  const saved = await saveOrchestrationProfile(payload);
  res.status(201).json(saved);
}));

// PUT /api/settings/orchestration-profiles/:id
router.put('/orchestration-profiles/:id', asyncHandler(async (req, res) => {
  const { updateOrchestrationProfile } = await import('../services/orchestrationProfiles.js');
  const payload = validateRequest(namedOrchestrationProfileSchema.partial(), req.body || {});
  const updated = await updateOrchestrationProfile(req.params.id, payload);
  res.json(updated);
}));

// DELETE /api/settings/orchestration-profiles/:id
router.delete('/orchestration-profiles/:id', asyncHandler(async (req, res) => {
  const { deleteOrchestrationProfile } = await import('../services/orchestrationProfiles.js');
  const result = await deleteOrchestrationProfile(req.params.id);
  res.json(result);
}));

// Validate every slice the patch carries against the validator table. Parsed fields are overlaid on the submitted slice to preserve forward-compatible
// fields, including nested fields stripped by Zod's default object policy; a field sent as `null` the schema does not keep becomes `undefined`, which
// the slice merge reads as "remove this key" (see overlayParsedSlice).
const validateSlices = (body) => {
  const patch = { ...body };
  for (const [path, schema] of SETTINGS_SLICE_VALIDATORS) {
    const [root, child] = path.split('.');
    const slice = child ? patch[root]?.[child] : patch[root];
    if (slice === undefined) continue;
    const parsed = validateRequest(schema, slice);
    const normalized = isPlainObject(parsed) ? overlayParsedSlice(slice, parsed) : parsed;
    patch[root] = child ? { ...patch[root], [child]: normalized } : normalized;
  }
  return patch;
};

// Checks beyond the schemas, applied to what a request itself carries. They are not re-run on the MERGED slice: a peer that left the tailnet after a
// routing was saved must not block an unrelated save of the same slice.
const assertSliceInvariants = async (patch) => {
  await assertAutofixerProvider(patch.autofixer?.providerId);
  if (patch.federation !== undefined) {
    // The schema only proves a route is well-SHAPED. A route naming a peer that
    // is unknown, switched off, not a media provider, not allowlisted for that
    // model, or outside the tailnet is well-shaped and permanently unusable —
    // and unattended work has no human at the moment it fails, so it would just
    // break every future Creative Director / Commission render in silence.
    // Refuse it here, where there IS a human. See routingPolicy.js.
    await assertMediaRoutingConfig(patch.federation.mediaRouting);
  }
  // Every local media lane spawns this interpreter (and image gen spawns the
  // `mflux-generate` beside it), so hold it to the guard the setup routes use:
  // a python basename, never an arbitrary binary (#8751). A cleared value
  // (`''`/`null`) falls back to interpreter discovery, so it stays allowed.
  const localPython = patch.imageGen?.local?.pythonPath;
  if (localPython != null && localPython !== '' && !isAllowedPython(localPython)) {
    throw new ServerError('imageGen.local.pythonPath must be a python interpreter (basename python/python3/python3.NN)', {
      status: 400, code: 'INVALID_PYTHON_PATH',
    });
  }
};

const parseSettingsPatch = async (body) => {
  const patch = validateSlices(body);
  await assertSliceInvariants(patch);
  return patch;
};

// `undefined` is the tombstone a null-clear leaves behind. Dropping it here (rather than leaving it for JSON.stringify) keeps the in-memory settings
// object, the realtime event and the response identical to what is persisted.
const pruneUndefined = (value) => {
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .map(([key, child]) => [key, pruneUndefined(child)]));
};

// Keys stored inside a slice that its schema does not describe because another route owns them (the legacy Beeper token, see preserveExternallyOwnedKeys
// and redactExternalTokens). The slice merge keeps them; the merged-slice recheck must not hold them to the slice's strict schema.
const EXTERNALLY_OWNED_SLICE_KEYS = Object.freeze({ beeper: ['token', 'tokenExpiresAt'] });
const withoutExternallyOwnedKeys = (key, slice) => {
  const owned = EXTERNALLY_OWNED_SLICE_KEYS[key];
  if (!owned || !isPlainObject(slice)) return slice;
  return Object.fromEntries(Object.entries(slice).filter(([child]) => !owned.includes(child)));
};

// Both write primitives merge an object slice one level into the stored slice: a key the request omits keeps its stored value, a key it carries
// replaces that key (nested objects and arrays as values), and `null` clears it per the slice's schema. A slice the request sends whose stored
// value is not an object (or is absent) is written as sent.
const mergeSlices = (current, patch) => {
  const next = { ...current };
  for (const [key, incoming] of Object.entries(patch)) {
    next[key] = pruneUndefined(isPlainObject(incoming) && isPlainObject(current[key]) ? { ...current[key], ...incoming } : incoming);
  }
  return next;
};

const saveSettingsPatch = async (body, slicePatch) => {
  // User-defined catalog types moved out of settings.json into PostgreSQL
  // (`catalog_user_types`, #1001). The `/api/catalog/types` routes are the only
  // write path; a `catalogUserTypes` key in a PUT /api/settings body (legacy
  // client, restore bundle) is stripped below alongside `secrets` so it can't
  // write a dead, unread slice back into settings.json (which the boot import
  // would then re-import and rename aside on the next restart, churning state).
  // Strip `secrets` from the incoming PUT body so an authenticated session
  // (or stolen cookie) can't disable the auth gate or clobber other secrets
  // by sending `{ "secrets": { ... } }` directly to /api/settings — that
  // would bypass the current-password proof the /api/auth/password routes
  // require. Secrets are write-only through their dedicated routes
  // (/api/auth/password, /api/github/secrets, etc.).
  // subscriptionCosts, subscriptionPlanTiers and usageApiBilledInstanceIds are
  // excluded from the generic shallow spread below and routed through their
  // dedicated savers — the same merge PUT /api/usage/subscriptions and PUT
  // /api/usage/fleet-billing use — so a restore dump cannot persist an
  // unvalidated slice, and a shallow `{ ...current, ...settingsPatch }` cannot
  // replace a map by dropping keys the incoming patch did not mention.
  const {
    secrets: _ignoredSecrets,
    passwordRiskRevision: _ignoredPasswordRiskRevision,
    // This machine's reservations are changed via the dedicated system routes.
    gpuQuietHours: _ignoredGpuQuietHours,
    catalogUserTypes: _ignoredTypes,
    // Retired with the native usage account editor (#15272): a restore dump or
    // legacy client must not write the dead slice back.
    usageNativeAccountSelections: _ignoredNativeAccountSelections,
    subscriptionCosts: subscriptionCostsPatch,
    subscriptionPlanTiers: subscriptionPlanTiersPatch,
    usageApiBilledInstanceIds: apiBilledPatch,
    ...initialSettingsPatch
  } = body || {};
  // updateSettingsWith (not updateSettings) so object slices merge into, and
  // persisted write-only tokens the incoming patch omits are kept from, the
  // freshest snapshot inside the write queue (see mergeSlices /
  // preserveExternallyOwnedKeys).
  // `actor: 'user'` is what separates a save made HERE — a human on the Settings
  // page — from every other `save()` caller (schedulers, sync hooks, feature
  // writes), which keep the `'system'` default in the operator-action ledger (#5594).
  let settingsPatch = initialSettingsPatch;
  let previousBeeperEnabled;
  let previousBeeperIntervalMinutes;
  let previousBeeperConnection;
  let previousBeeperGates;
  let previousItermFeature;
  let previousDockerContainmentEnabled;
  let merged = await updateSettingsWith(async (current) => {
    // Read inside the queue, against the freshest persisted snapshot — a stale pre-image here could
    // read a no-op as a flip, or a real flip as a no-op.
    if (slicePatch) {
      const { slicePath, partial } = slicePatch;
      const [root, child] = slicePath.split('.');
      const parent = isPlainObject(current[root]) ? current[root] : {};
      const existing = child ? parent[child] : current[root];
      // Shallow merge at exactly the selected slice: objects/arrays/null supplied
      // as values replace that key, including explicit clearing.
      const updated = { ...(isPlainObject(existing) ? existing : {}), ...partial };
      settingsPatch = { [root]: child ? { ...parent, [child]: updated } : updated };
    }
    previousBeeperEnabled = current?.beeper?.enabled === true;
    previousBeeperIntervalMinutes = current?.beeper?.intervalMinutes;
    previousBeeperConnection = JSON.stringify([current?.beeper?.baseUrl, current?.beeper?.allowNonLoopbackBaseUrl]);
    previousBeeperGates = JSON.stringify([current?.instanceFeatures?.beeper, current?.instanceFeatureGroups?.comms]);
    previousItermFeature = current?.instanceFeatures?.iterm?.enabled;
    previousDockerContainmentEnabled = current?.instanceFeatures?.['docker-containment']?.enabled === true;
    const next = mergeSlices(current, settingsPatch);
    // Recheck the merged slices against the shared contracts. Only the validation
    // outcome is used: stored fields the request omitted are never rewritten.
    validateSlices(Object.fromEntries(Object.keys(settingsPatch).map((key) => [key, withoutExternallyOwnedKeys(key, next[key])])));
    return preserveExternallyOwnedKeys(next, current);
  }, { actor: 'user' });
  if (settingsPatch.instanceFeatures?.eidoverse !== undefined) {
    const { reconcileEidoverseRuntime } = await import('../services/eidoverse/eidoverseRuntime.js');
    await reconcileEidoverseRuntime()
      .catch((err) => logEidoverseStartupDeferred(err));
  }
  // Neither iTerm2 nor Docker containment subscribes to `settingsEvents`, so
  // bulk settings saves must reconcile their live runtimes just like
  // `PUT /api/settings/features/:featureId` does (#21391). `iterm` compares raw
  // tri-state (`undefined` can auto-enable on macOS); `docker-containment` has
  // no detector and defaults off, so comparing effective booleans keeps
  // untouched or already-off saves at zero Docker calls.
  if (merged?.instanceFeatures?.iterm?.enabled !== previousItermFeature) {
    await reconcileItermOnToggle();
  }
  const nextDockerContainmentEnabled = merged?.instanceFeatures?.['docker-containment']?.enabled === true;
  if (nextDockerContainmentEnabled !== previousDockerContainmentEnabled) {
    await reconcileDockerContainmentOnToggle(nextDockerContainmentEnabled);
  }
  // A beeper save that flips `enabled` never armed the scheduler until a
  // restart. `startBeeperScheduler()` is the only thing that registers the
  // sweep, and it's reached exclusively through `reconcileBeeperArming` —
  // which the feature and comms-group toggles call, but this generic PUT path
  // never did. `undefined` counts as `false` on both sides, matching how
  // `getBeeperSyncConfig()` reads the stored flag, so an install that has
  // never touched the Beeper card doesn't read as a flip. Fires AFTER the
  // write above so the reconcile (and the scheduler's own re-read) see the
  // value that was actually persisted, not the request body.
  const nextBeeperEnabled = merged?.beeper?.enabled === true;
  const beeperIntervalChanged = merged?.beeper?.intervalMinutes !== previousBeeperIntervalMinutes;
  if (nextBeeperEnabled !== previousBeeperEnabled) {
    // Fork issue #94: the flip branch does NOT always get a fresh
    // registration. `reconcileBeeperArming` only registers the scheduler when
    // it is not already registered (fork issue #79's re-registration guard in
    // beeperArming.js), and a true→false save deliberately leaves the
    // scheduler registered — it just gates per tick (see the true→false test
    // beside this route's other Beeper tests) — so a false→true flip right
    // after finds it already registered and the reconcile below is a no-op
    // for the scheduler. Capture that "already registered" state BEFORE
    // reconciling: if this save also changed the interval, the still-
    // registered event is holding the stale `intervalMs`
    // `createSettingsGatedScheduler.js` locked in at `schedule()` time, so
    // restart explicitly to pick up what was just persisted.
    const { isBeeperSchedulerRegistered } = await import('../services/beeper/beeperScheduler.js');
    const wasSchedulerRegisteredBeforeReconcile = isBeeperSchedulerRegistered();
    await reconcileBeeperArming('sync-toggle');
    if (nextBeeperEnabled && beeperIntervalChanged && wasSchedulerRegisteredBeforeReconcile) {
      await restartBeeperSchedulerForIntervalChange('sync-toggle-interval-change');
    }
  } else if (beeperIntervalChanged) {
    // Fork issue #79: an interval-only change (no `enabled` flip) still has to
    // take effect without a restart.
    await restartBeeperSchedulerForIntervalChange('interval-change');
  }
  const beeperConnectionChanged = JSON.stringify([merged?.beeper?.baseUrl, merged?.beeper?.allowNonLoopbackBaseUrl]) !== previousBeeperConnection;
  const beeperGatesChanged = JSON.stringify([merged?.instanceFeatures?.beeper, merged?.instanceFeatureGroups?.comms]) !== previousBeeperGates;
  if (beeperConnectionChanged || beeperGatesChanged) {
    await reconcileBeeperArming('connection-settings', { restartSocket: beeperConnectionChanged });
  }
  if (subscriptionCostsPatch !== undefined) {
    const costs = await saveSubscriptionCosts(subscriptionCostsPatch, { actor: 'user' });
    merged = { ...merged, subscriptionCosts: costs };
  }
  if (subscriptionPlanTiersPatch !== undefined) {
    const tiers = await savePlanTiers(subscriptionPlanTiersPatch, { actor: 'user' });
    merged = { ...merged, subscriptionPlanTiers: tiers };
  }
  if (apiBilledPatch !== undefined) {
    const ids = await saveApiBilledInstanceIds(apiBilledPatch, { actor: 'user' });
    merged = { ...merged, usageApiBilledInstanceIds: ids };
  }
  // The queue caches parallel limits in-process; sync them from the
  // merged value so a save takes effect without a restart and without
  // re-reading the file.
  syncParallelLimits(merged);
  setCodexParallelLimit(merged.imageGen?.codex?.parallelLimit ?? CODEX_PARALLEL_DEFAULT);
  // Series Autopilot crons re-register themselves off settings.js's
  // `settings:updated` event (see seriesAutopilotScheduler.js) — the save above
  // already emitted it — so an added/removed/edited schedule takes effect
  // immediately without a restart, and this route stays decoupled from the
  // autopilot pipeline graph.
  if (settingsPatch.softwareAutoMaintenance !== undefined) {
    const { syncSoftwareAutoMaintenanceSchedule } = await import('../services/software/softwareAutoMaintenance.js');
    await syncSoftwareAutoMaintenanceSchedule(merged)
      .catch((err) => console.error(`❌ Software auto-maintenance schedule reconcile failed: ${err.message}`));
  }
  if (settingsPatch.untrustedContent !== undefined) {
    const { clearPendingMergeAssessmentHolds } = await import('../services/prWatcher.js');
    await clearPendingMergeAssessmentHolds()
      .catch((err) => console.error(`❌ Could not re-arm pending-merge assessments after a policy save: ${err.message}`));
  }
  return sanitizeSettingsForResponse(merged);
};

// Keys a PUT may still carry but never writes: `saveSettingsPatch` strips them, so a legacy client or restore dump that echoes one is tolerated.
const STRIPPED_PUT_KEYS = new Set(['secrets', 'passwordRiskRevision', 'gpuQuietHours', 'catalogUserTypes', 'usageNativeAccountSelections']);

// PUT writes top-level keys. A key whose stored value is an object is merged one level, exactly as the slice PATCH merges (see mergeSlices), and
// every slice is validated through the same table. A key no validator owns is refused rather than stored unchecked.
router.put('/', asyncHandler(async (req, res) => {
  const body = validateRequest(settingsPutSchema, req.body);
  const unknown = Object.keys(body).filter((key) => !STRIPPED_PUT_KEYS.has(key) && !isKnownSettingsRoot(key));
  if (unknown.length) {
    throw new ServerError(`Unknown settings key: ${unknown.join(', ')}`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const patch = await parseSettingsPatch(body);
  // Whole-form clients may echo an old GET. Only keyed operations own guide choices.
  delete patch.onboarding;
  res.json(await saveSettingsPatch(patch));
}));

router.post('/onboarding/present', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(onboardingPresentationRequestSchema, req.body);
  const { getGettingStarted } = await import('../services/gettingStarted.js');
  const { welcome, recipes } = await getGettingStarted({ dashboard: true });
  if (!welcome && !recipes.length) return res.json({ welcome: false, suggestions: [] });
  res.json(await reserveSetupPresentation({ welcome,
    recipes: recipes.map(({ id, revision, suggest }) => ({ id, revision, suggested: suggest })) }, SETUP_RECIPES));
}));

router.post('/onboarding/presented', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { presentationId } = validateRequest(onboardingAcknowledgmentSchema, req.body);
  await acknowledgeSetupPresentation(presentationId);
  res.json({ success: true });
}));

router.put('/onboarding/recovery-coverage', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { kind } = validateRequest(recoveryCoverageSchema, req.body);
  const saved = await setRecoveryCoverage(kind);
  emitToOperators('onboarding:changed', { id: 'recovery-plan', decision: 'coverage' });
  res.json(saved);
}));

router.patch('/onboarding/:recipeId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const id = validateRequest(onboardingRecipeSchema, req.params.recipeId);
  const { decision } = validateRequest(onboardingDecisionSchema, req.body);
  const saved = await setSetupRecipeDecision(id, decision, SETUP_RECIPES.find(recipe => recipe.id === id).revision);
  emitToOperators('onboarding:changed', { id, decision });
  res.json(saved);
}));

router.patch('/slice', asyncHandler(async (req, res) => {
  const patch = validateRequest(settingsSlicePatchSchema, req.body);
  const [root, child] = patch.slicePath.split('.');
  await assertSliceInvariants({ [root]: child ? { [child]: patch.partial } : patch.partial });
  res.json(await saveSettingsPatch({}, patch));
}));

export default router;
