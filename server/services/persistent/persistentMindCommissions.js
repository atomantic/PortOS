/** Bounded Persistent Mind creative commission management with render-backend, assignment, and scheduler/autonomy gates. */

import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import {
  ABILITY_GENERATION_SPEC,
  COMMISSION_RENDER_BACKEND_AUTO,
  CREATIVE_COMMISSION_ABILITIES,
  CREATIVE_COMMISSION_SCHEDULE_KINDS,
  SKETCH_SEED_SOURCES,
  SKETCH_SET_KINDS,
  SKETCH_TEXT_FORMS,
  SKETCH_TEXT_TENSES,
  SKETCH_SET_MAX,
} from '../../lib/creative/creativeCommissionSpec.js';
import {
  creativeCommissionCreateSchema,
  creativeCommissionUpdateSchema,
} from '../../lib/creative/creativeCommissionValidation.js';
import { getCreativeAutonomyMode } from '../../lib/domainAutonomy.js';
import {
  QUEUEABLE_IMAGE_MODES,
  VIDEO_GEN_MODES,
  audioJobMode,
} from '../../lib/generationModes.js';
import { getImageModels, getVideoModels } from '../../lib/mediaModels.js';
import { mindMediaRule, normalizeMindMediaPolicy } from '../../lib/persistent/mindMediaPolicy.js';
import {
  isPersistentMindTaskModelAllowed,
  normalizePersistentMindCapabilities,
} from '../../lib/persistent/persistentMindCapabilities.js';
import { normalizePersistentMindWakeSignals } from '../../lib/persistent/persistentMindWakeSignals.js';
import { imageModeCandidates, pickUsableMode } from '../../lib/renderModeLadder.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { loadState } from '../cos/cosState.js';
import { getDomainBudgetStatus } from '../domainUsage.js';
import {
  createCommission,
  deleteCommission,
  getCommission,
  listCommissionSummariesPage,
  updateCommission,
} from '../creativeCommissions/store.js';
import { runCommissionNow } from '../creativeCommissions/scheduler.js';
import { describeLocalWriter } from '../creativeSketches/sketchWriter.js';
import { getProviderById } from '../provider/providers.js';
import { getSettings } from '../settings.js';
import { resolveVideoMode } from '../videoGen/modes.js';

const MAX_RECENT_RUNS = 10;
const MAX_RECENT_FEEDBACK = 10;
const MAX_MODEL_LIST = 30;
const DEFAULT_LIST_LIMIT = 25;

const commissionLink = (id) => `/creative-commission/${encodeURIComponent(id)}`;

const denyBackend = (message) => new ServerError(message, {
  status: 403,
  code: 'MIND_COMMISSION_BACKEND_DENIED',
});

const denyAssignment = (message) => new ServerError(message, {
  status: 403,
  code: 'MIND_COMMISSION_ASSIGNMENT_DENIED',
});

const readLiveContext = async (authorityCapabilities) => {
  const root = await loadState();
  const capabilities = normalizePersistentMindCapabilities(
    authorityCapabilities ?? root.config?.persistentMindCapabilities,
  );
  const wakeSignals = normalizePersistentMindWakeSignals(root.config?.persistentMindWakeSignals);
  const mediaPolicy = normalizeMindMediaPolicy(wakeSignals.mediaPolicy);
  return { root, capabilities, mediaPolicy };
};

const assertRenderBackendAllowed = (mediaPolicy, kind, mode) => {
  if (mode === COMMISSION_RENDER_BACKEND_AUTO) {
    throw denyBackend(`Use an explicit ${kind} render backend (such as 'local'); 'auto' is not permitted for Mind-managed creative commissions.`);
  }
  if (mindMediaRule(mediaPolicy, kind, mode) !== 'allow') {
    throw denyBackend(`${kind === 'image' ? 'Image' : 'Video'} render backend '${mode}' is not approved for unattended Mind creative commissions.`);
  }
};

const assertMusicEngineAllowed = (musicEngineId) => {
  if (!musicEngineId) return;
  if (audioJobMode(musicEngineId)) {
    throw denyBackend(`Hosted music engine '${musicEngineId}' is not permitted for Mind-managed creative commissions; use a local music engine.`);
  }
};

const assertAssignmentAllowed = async (assignment, capabilities) => {
  const providerId = typeof assignment?.providerId === 'string' ? assignment.providerId.trim() : '';
  if (!providerId) return;
  const model = typeof assignment?.model === 'string' ? assignment.model.trim() : '';
  if (!isPersistentMindTaskModelAllowed(capabilities, providerId, model)) {
    throw denyAssignment(`Provider '${providerId}'${model ? ` with model '${model}'` : ''} is not in the Persistent Mind task model allowlist.`);
  }
  const provider = await getProviderById(providerId);
  if (!provider || provider.enabled === false) {
    throw new ServerError(`Provider '${providerId}' is not configured or is disabled.`, {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
};

const assertSketchSetBackendsAllowed = (mediaPolicy, sketchSet, { checkAllModes = false } = {}) => {
  if (!sketchSet) return;
  const imageCount = sketchSet.counts?.image || 0;
  const clipCount = sketchSet.counts?.clip || 0;
  if (imageCount > 0 || checkAllModes) {
    assertRenderBackendAllowed(mediaPolicy, 'image', sketchSet.imageMode ?? 'local');
  }
  if (clipCount > 0 || checkAllModes) {
    assertRenderBackendAllowed(mediaPolicy, 'video', sketchSet.clipMode ?? 'local');
  }
};

// A video can also commission stills. Each used stage needs its own media authorization.
function assertReferenceBackendsAllowed(mediaPolicy, production) {
  if (!production) return;
  const pins = new Set();
  if (production.openingFrame) pins.add(production.references);
  for (const subject of production.subjects) {
    if (!subject.sheet) continue;
    pins.add(subject.type === 'character' && production.castSheets ? production.castSheets : production.references);
  }
  for (const pin of pins) assertRenderBackendAllowed(mediaPolicy, 'image', pin?.mode || COMMISSION_RENDER_BACKEND_AUTO);
}

const assertPatchBackendsAllowed = (mediaPolicy, payload) => {
  assertReferenceBackendsAllowed(mediaPolicy, payload.brief?.production);
  if (payload.generation?.imageMode !== undefined) {
    assertRenderBackendAllowed(mediaPolicy, 'image', payload.generation.imageMode);
  }
  if (payload.generation?.videoMode !== undefined) {
    assertRenderBackendAllowed(mediaPolicy, 'video', payload.generation.videoMode);
  }
  if (payload.sketchSet) {
    assertSketchSetBackendsAllowed(mediaPolicy, payload.sketchSet, {
      checkAllModes: payload.sketchSet.imageMode !== undefined || payload.sketchSet.clipMode !== undefined,
    });
  }
  if (payload.brief?.musicTaste?.musicEngineId) {
    assertMusicEngineAllowed(payload.brief.musicTaste.musicEngineId);
  }
};

const applyDefaultLocalRenderMode = (payload, ability) => {
  if (payload.sketchSet) return payload;
  const generation = payload.generation ? { ...payload.generation } : {};
  if (ability === 'image' && generation.imageMode === undefined) {
    generation.imageMode = 'local';
    return { ...payload, generation };
  }
  if ((ability === 'video' || ability === 'music-video') && generation.videoMode === undefined) {
    generation.videoMode = 'local';
    return { ...payload, generation };
  }
  return payload;
};

const projectRun = (run) => ({
  id: run.id,
  ranAt: run.ranAt,
  status: run.status,
  trigger: run.trigger,
  ...(run.projectId ? { projectId: run.projectId } : {}),
  ...(run.sketchIds?.length ? { sketchIds: run.sketchIds } : {}),
  ...(run.reason ? { reason: run.reason } : {}),
  ...(run.error ? { error: run.error } : {}),
  ...(run.note ? { note: run.note } : {}),
  ...(run.skippedCount > 1 ? { skippedCount: run.skippedCount } : {}),
});

const projectFeedback = (entry) => ({
  id: entry.id,
  ...(entry.runId ? { runId: entry.runId } : {}),
  rating: entry.rating,
  ...(entry.note ? { note: entry.note } : {}),
  ...(entry.tags?.length ? { tags: entry.tags } : {}),
  at: entry.at,
});

const projectCommissionReceipt = (commission) => ({
  ok: true,
  id: commission.id,
  name: commission.name,
  enabled: commission.enabled,
  targetAbility: commission.targetAbility,
  ...(commission.sketchSet ? { sketchSet: commission.sketchSet } : {}),
  brief: commission.brief,
  schedule: commission.schedule,
  generation: commission.generation,
  assignment: commission.assignment,
  feedbackWindow: commission.feedbackWindow,
  updatedAt: commission.updatedAt,
  link: commissionLink(commission.id),
});

export async function listMindCommissions({ limit = DEFAULT_LIST_LIMIT, offset = 0 } = {}) {
  const page = await listCommissionSummariesPage({ limit, offset });
  return {
    total: page.total,
    limit,
    offset,
    items: page.items.map((item) => ({ ...item, link: commissionLink(item.id) })),
    link: '/creative-commission',
  };
}

export async function readMindCommission({ id }) {
  const commission = await getCommission(id);
  const runs = Array.isArray(commission.runs) ? commission.runs : [];
  const feedback = Array.isArray(commission.feedback) ? commission.feedback : [];
  return {
    ...projectCommissionReceipt(commission),
    createdAt: commission.createdAt,
    runCount: runs.length,
    recentRuns: runs.slice(-MAX_RECENT_RUNS).map(projectRun),
    feedbackCount: feedback.length,
    recentFeedback: feedback.slice(-MAX_RECENT_FEEDBACK).map(projectFeedback),
  };
}

export async function readMindCommissionOptions({ capabilities: authorityCapabilities } = {}) {
  const [{ root, capabilities, mediaPolicy }, sketchWriter, budget] = await Promise.all([
    readLiveContext(authorityCapabilities),
    describeLocalWriter().catch((err) => ({ reason: err?.message || 'Unavailable' })),
    getDomainBudgetStatus('cos').catch(() => null),
  ]);
  const allowedImageModes = QUEUEABLE_IMAGE_MODES.filter((mode) => mindMediaRule(mediaPolicy, 'image', mode) === 'allow');
  const allowedVideoModes = VIDEO_GEN_MODES.filter((mode) => mindMediaRule(mediaPolicy, 'video', mode) === 'allow');
  const localImageModels = getImageModels().slice(0, MAX_MODEL_LIST).map((model) => ({
    id: model.id,
    name: model.name,
  }));
  const localVideoModels = getVideoModels().slice(0, MAX_MODEL_LIST).map((model) => ({
    id: model.id,
    name: model.name,
  }));
  return {
    abilities: [...CREATIVE_COMMISSION_ABILITIES],
    generationSpec: ABILITY_GENERATION_SPEC,
    scheduleKinds: [...CREATIVE_COMMISSION_SCHEDULE_KINDS],
    sketchSet: {
      kinds: [...SKETCH_SET_KINDS],
      maxTotal: SKETCH_SET_MAX,
      sources: [...SKETCH_SEED_SOURCES],
      textForms: [...SKETCH_TEXT_FORMS],
      textTenses: [...SKETCH_TEXT_TENSES],
    },
    allowedImageModes,
    allowedVideoModes,
    localImageModels,
    localVideoModels,
    sketchWriter,
    autonomy: {
      creativeMode: getCreativeAutonomyMode(root.config),
      cosBudget: budget ? { withinBudget: budget.withinBudget, remaining: budget.remaining ?? null } : null,
    },
    assignmentPolicy: {
      restrictedToTaskModelAllowlist: capabilities.taskModelAllowlistInvalid === true || capabilities.taskModelAllowlist.length > 0,
      taskModelAllowlistInvalid: capabilities.taskModelAllowlistInvalid === true,
      allowlistCount: capabilities.taskModelAllowlist.length,
    },
    boundaries: {
      autoRenderModePermitted: false,
      hostedMusicEnginesPermitted: false,
    },
  };
}

export async function createMindCommission(input, { capabilities: authorityCapabilities } = {}) {
  const { capabilities, mediaPolicy } = await readLiveContext(authorityCapabilities);
  const ability = input.targetAbility || 'video';
  const prepared = applyDefaultLocalRenderMode(input, ability);
  const validated = validateRequest(creativeCommissionCreateSchema, prepared);
  assertPatchBackendsAllowed(mediaPolicy, validated);
  await assertAssignmentAllowed(validated.assignment, capabilities);
  await assertAssignmentAllowed(validated.assignment?.design, capabilities);
  const created = await createCommission(validated);
  return projectCommissionReceipt(created);
}

export async function updateMindCommission({ id, ...patch }, { capabilities: authorityCapabilities } = {}) {
  const { capabilities, mediaPolicy } = await readLiveContext(authorityCapabilities);
  let prepared = { ...patch };
  if (prepared.targetAbility) {
    const existing = await getCommission(id);
    if (existing.targetAbility !== prepared.targetAbility && !prepared.sketchSet && !existing.sketchSet) {
      prepared = applyDefaultLocalRenderMode(prepared, prepared.targetAbility);
    }
  }
  const validated = validateRequest(creativeCommissionUpdateSchema, prepared);
  assertPatchBackendsAllowed(mediaPolicy, validated);
  await assertAssignmentAllowed(validated.assignment, capabilities);
  await assertAssignmentAllowed(validated.assignment?.design, capabilities);
  const updated = await updateCommission(id, validated);
  return projectCommissionReceipt(updated);
}

export async function runMindCommission({ id }, { capabilities: authorityCapabilities } = {}) {
  const [{ mediaPolicy, capabilities }, commission, settings] = await Promise.all([
    readLiveContext(authorityCapabilities),
    getCommission(id),
    getSettings().catch(() => ({})),
  ]);
  assertReferenceBackendsAllowed(mediaPolicy, commission.brief?.production);
  await assertAssignmentAllowed(commission.assignment?.design, capabilities);
  if (commission.sketchSet) {
    assertSketchSetBackendsAllowed(mediaPolicy, commission.sketchSet);
  } else {
    if (commission.targetAbility === 'image') {
      const requested = commission.generation?.imageMode;
      const effectiveImageMode = requested && requested !== COMMISSION_RENDER_BACKEND_AUTO
        ? requested
        : pickUsableMode(settings, imageModeCandidates(settings, RENDER_TARGET.CREATIVE_AGENT, null, { needsInputImages: false })) || 'local';
      assertRenderBackendAllowed(mediaPolicy, 'image', effectiveImageMode);
    }
    if (commission.targetAbility === 'video' || commission.targetAbility === 'music-video') {
      const requested = commission.generation?.videoMode === COMMISSION_RENDER_BACKEND_AUTO
        ? null : commission.generation?.videoMode;
      const effectiveVideoMode = resolveVideoMode(requested, settings, { target: RENDER_TARGET.CREATIVE_AGENT });
      assertRenderBackendAllowed(mediaPolicy, 'video', effectiveVideoMode);
    }
    if (commission.brief?.musicTaste?.musicEngineId) {
      assertMusicEngineAllowed(commission.brief.musicTaste.musicEngineId);
    }
  }
  const outcome = await runCommissionNow(id);
  return {
    ok: outcome.status !== 'failed',
    id,
    status: outcome.status,
    ...(outcome.projectId ? { projectId: outcome.projectId } : {}),
    ...(outcome.sketchIds?.length ? { sketchIds: outcome.sketchIds } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.rendering !== undefined ? { rendering: outcome.rendering } : {}),
    ...(outcome.run?.id ? { runId: outcome.run.id } : {}),
    link: commissionLink(id),
  };
}

export async function deleteMindCommission({ id }) {
  const result = await deleteCommission(id);
  return { ok: true, ...result };
}
