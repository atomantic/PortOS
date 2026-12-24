/**
 * Three.js Models orchestration — gallery lineage, provider dispatch, validated
 * procedural scene generation, persistence, retry/refinement, and source export.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, resolveGalleryImage } from '../../lib/fileUtils.js';
import { runPromptThroughProvider } from '../promptRunner.js';
import { runCancellablePrompt } from '../cancellablePrompt.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { buildThreejsFactorySource, threejsSculptSpecSchema } from '../../lib/threejs/threejsModel.js';
import { buildThreejsAnimationFeedback, summarizeThreejsAnimation } from '../../lib/threejs/threejsModelAnimation.js';
import { buildThreejsCoverageFeedback, evaluateThreejsPartCoverage } from '../../lib/threejs/threejsModelCoverage.js';
import { buildThreejsFlatnessFeedback, evaluateThreejsFlatness } from '../../lib/threejs/threejsModelFlatness.js';
import { buildThreejsMaterialFeedback, evaluateThreejsMaterialPlausibility } from '../../lib/threejs/threejsModelMaterialAudit.js';
import { buildThreejsPenetrationFeedback, evaluateThreejsPenetration } from '../../lib/threejs/threejsModelPenetration.js';
import { buildThreejsPhysicalAuditFeedback, evaluateThreejsPhysicalAudit } from '../../lib/threejs/threejsModelPhysicalAudit.js';
import { evaluateThreejsRigReadiness } from '../../lib/threejs/threejsModelRig.js';
import { GENERAL_FAMILY_ID } from '../../lib/threejs/threejsModelFamilies.js';
import { resolveCliEffort } from '../../lib/provider/providerModels.js';
import { getActiveProvider, getProviderById } from '../provider/providers.js';
import { admittedRenderMap } from '../renderActivity.js';
import { buildThreejsGenerationPrompt, REFERENCE_IMAGE_UNAVAILABLE } from './prompt.js';
import { failedAttemptPatch, trimRuns, updateRun } from '../modelStore.js';
import * as store from './db.js';

const SUPPORTED_PROVIDER_TYPES = new Set(['api', 'cli', 'tui']);
// Tracked in renderActivity + maintenance admission so Live Activity, the
// system-idle verdict and update preflight observe in-flight Three.js
// generations continuously across retries/fallbacks and post-LLM audits.
const activeOperations = admittedRenderMap('threejs-model', {
  noun: 'Three.js model generation',
  link: (_operationId, modelId) => `/3d/threejs/${encodeURIComponent(modelId)}`,
});

// operationId → the AbortController of an in-flight generation, so Stop and
// Delete can end the provider run instead of leaving it burning the provider.
const activeControllers = new Map();

const cleanError = (error) => String(error?.message || error || 'Generation failed').slice(0, 2_000);
const isReferenceImageUnavailable = (value) => value?.error === REFERENCE_IMAGE_UNAVAILABLE && Object.keys(value).length === 1;
const isGenerationResponse = (value) => isReferenceImageUnavailable(value) || threejsSculptSpecSchema.safeParse(value).success;

async function resolveProvider(providerId) {
  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider || provider.enabled === false) {
    throw new ServerError('Choose an enabled AI provider', { status: 400, code: 'PROVIDER_UNAVAILABLE' });
  }
  if (!SUPPORTED_PROVIDER_TYPES.has(provider.type)) {
    throw new ServerError(`Provider ${provider.name || provider.id} cannot generate a Three.js model`, {
      status: 400,
      code: 'PROVIDER_TYPE_UNSUPPORTED',
    });
  }
  return provider;
}

// Every write a run makes goes through its own operation: a deleted record or a
// newer operation makes the write a quiet no-op rather than a NOT_FOUND to log.
const mutateOwnedRun = (id, operationId, build) => store.mutateModel(id, (current) => {
  if (current.deleted || current.generationOperationId !== operationId) return null;
  return build(current);
}, { includeDeleted: true });

async function failGeneration(id, operationId, error, runMeta = null) {
  const message = cleanError(error);
  await mutateOwnedRun(id, operationId, (current) => ({
    ...current,
    ...failedAttemptPatch(Boolean(current.spec), { error: message, generationOperationId: null }),
    runs: updateRun(current.runs, operationId, {
      status: 'failed',
      ...(runMeta?.runId ? { runId: runMeta.runId } : {}),
      ...(runMeta?.providerId ? { providerId: runMeta.providerId } : {}),
      ...(runMeta?.model !== undefined ? { model: runMeta.model } : {}),
      error: message,
      completedAt: new Date().toISOString(),
    }),
  })).catch((persistError) => {
    activeOperations.markUnsettled(operationId);
    console.error(`❌ Three.js model ${id} failure could not be persisted: ${persistError.message}`);
  });
}

// A stopped attempt is not a failure: it is recorded as canceled, and a model that
// already holds a generated scene returns to `ready` with that scene untouched.
async function recordCancellation(id, operationId, runMeta = null) {
  await mutateOwnedRun(id, operationId, (current) => ({
    ...current,
    status: current.spec ? 'ready' : 'canceled',
    error: null,
    generationOperationId: null,
    runs: updateRun(current.runs, operationId, {
      status: 'canceled',
      ...(runMeta?.runId ? { runId: runMeta.runId } : {}),
      completedAt: new Date().toISOString(),
    }),
  })).catch((persistError) => {
    activeOperations.markUnsettled(operationId);
    console.error(`❌ Three.js model ${id} cancellation could not be persisted: ${persistError.message}`);
  });
}

// Resolve every reference to a gallery file or refuse the run naming the missing one.
function resolveReferenceImages(referenceImages) {
  return (Array.isArray(referenceImages) ? referenceImages : []).map((ref) => {
    const path = resolveGalleryImage(ref.filename);
    if (!path) {
      throw new ServerError(`Reference image ${ref.filename} is no longer in the gallery`, { status: 409, code: 'GALLERY_IMAGE_NOT_FOUND' });
    }
    return { ...ref, path };
  });
}

async function executeGeneration({
  id,
  operationId,
  provider,
  requestedModel,
  requestedEffort,
  imagePaths,
  prompt,
  family,
  signal,
}) {
  let lastRunMeta = null;
  let runMetaWrite = Promise.resolve();
  try {
    const result = await runCancellablePrompt(runPromptThroughProvider, {
      provider,
      model: requestedModel || undefined,
      // No-op for API providers and for CLI/TUI providers with no effort
      // control — runPromptThroughProvider clamps/drops it per provider.
      effort: requestedEffort || undefined,
      prompt,
      source: 'threejs-model-generation',
      // Runtime-data cwd organizes output; it does not sandbox CLI/TUI tools.
      // HTTP create/refine requires operator authority, including API requests
      // that fall back to a tool-capable provider.
      cwd: PATHS.data,
      screenshots: provider.type === 'api' ? imagePaths : [],
      // Use the effective model here so a configured fallback can't bypass the image requirement.
      beforeExecute: ({ model }) => {
        if (model === 'opencode/big-pickle') {
          throw new Error('OpenCode Big Pickle accepts text only. Retry with a provider and model that can view the primary reference image.');
        }
      },
      // A provider reporting inaccessible input has completed the prompt. Keep it out of schema retries.
      responseSchema: isGenerationResponse,
      timeout: Math.max(provider.timeout || 0, 10 * 60 * 1000),
      onRunCreated: (runId, meta) => {
        const nextRunMeta = {
          runId,
          providerId: meta?.providerId || provider.id,
          model: meta?.model ?? requestedModel ?? provider.defaultModel ?? null,
        };
        lastRunMeta = nextRunMeta;
        runMetaWrite = runMetaWrite.then(() => mutateOwnedRun(id, operationId, (current) => {
          if (lastRunMeta !== nextRunMeta) return null;
          return {
            ...current,
            providerId: nextRunMeta.providerId,
            model: nextRunMeta.model,
            runs: updateRun(current.runs, operationId, nextRunMeta),
          };
        })).catch((persistError) => {
          console.error(`❌ Three.js model ${id} active run could not be persisted: ${persistError.message}`);
        });
      },
    }, signal);
    await runMetaWrite;
    const extracted = extractJson(result.text, {
      skipInnerFence: true,
      shapePredicate: isGenerationResponse,
    });
    if (isReferenceImageUnavailable(extracted.value)) {
      throw new Error('The AI provider could not inspect the primary reference image. Retry with a provider and model that can view images.');
    }
    const spec = threejsSculptSpecSchema.parse(extracted.value);
    // A structural miss is not a parse failure — a spec that promises more than
    // it builds is still a usable generation, so the gate is recorded on the
    // record and surfaced as refinement feedback rather than thrown away.
    const coverage = evaluateThreejsPartCoverage(spec, { family });
    // Likewise for a spec that builds everything it promised out of slabs: it
    // renders correctly from the generated camera, so it is recorded rather than
    // rejected — the user sees it and an unsteered refinement asks for depth.
    const flatness = evaluateThreejsFlatness(spec);
    // And likewise for a spec whose parts are modelled inside each other, or
    // driven through each other by a clip: it still renders, and from the hero
    // angle it still looks right, so the finding is recorded and fed back
    // rather than thrown away.
    const penetration = evaluateThreejsPenetration(spec);
    // And likewise for deterministic physical-conformance audits: floating parts,
    // swallowed geometry, coplanar z-fighting surfaces, unprovenanced clip transitions,
    // and non-uniform parent scales cascading into nested parts.
    const physicalAudit = evaluateThreejsPhysicalAudit(spec);
    // And likewise for a spec whose materials parse cleanly but describe the
    // wrong substance — metalness 0.9 oak, transmission 1.0 steel. Advisory by
    // construction: a stylized model is entitled to break the priors, so the
    // finding is recorded and fed back and nothing is ever clamped.
    const materialPlausibility = evaluateThreejsMaterialPlausibility(spec);
    // Nothing PortOS generates is skinned, so what gets recorded is whether the
    // spec declared an articulation graph a later rig path could attach to — and
    // when it did not, the reason. A model with no graph reports not-ready with
    // reasons rather than passing silently.
    const rig = evaluateThreejsRigReadiness(spec);
    // What the spec DECLARED it can play. Nothing is skinned and no clip is
    // executed here — this is the inventory, so the record answers "static
    // assembly" versus "3 clips" without re-deriving it on every read.
    const animation = summarizeThreejsAnimation(spec);
    const completedAt = new Date().toISOString();
    const effectiveProvider = result.provider?.id || result.fallbackProvider?.id || provider.id;
    const effectiveModel = result.model || requestedModel || provider.defaultModel || null;

    await mutateOwnedRun(id, operationId, (current) => {
      return {
        ...current,
        providerId: effectiveProvider,
        model: effectiveModel,
        status: 'ready',
        spec,
        coverage,
        flatness,
        penetration,
        physicalAudit,
        rig,
        animation,
        materialPlausibility,
        error: null,
        generationOperationId: null,
        generatedAt: completedAt,
        runs: updateRun(current.runs, operationId, {
          status: 'completed',
          runId: result.runId,
          providerId: effectiveProvider,
          model: effectiveModel,
          completedAt,
        }),
      };
    });
    console.log(`🧊 Three.js model ready: ${id} (${effectiveProvider}/${effectiveModel || 'default'})`);
    if (coverage.errorCount > 0) {
      console.warn(`⚠️ Three.js model ${id} assembly coverage: ${coverage.errorCount} error, ${coverage.warningCount} warning finding(s)`);
    }
    if (flatness.warningCount > 0) {
      console.warn(`⚠️ Three.js model ${id} cross-section: ${flatness.flatIdentityDetailCount}/${flatness.identityDetailCount} identity feature(s) built only from flat parts`);
    }
    if (penetration.errorCount > 0 || penetration.warningCount > 0) {
      console.warn(`⚠️ Three.js model ${id} cross-part penetration: ${penetration.errorCount} error, ${penetration.warningCount} warning finding(s) over ${penetration.comparedPairCount} compared pair(s)`);
    }
    if (physicalAudit.errorCount > 0 || physicalAudit.warningCount > 0) {
      console.warn(`⚠️ Three.js model ${id} physical audit: ${physicalAudit.errorCount} error, ${physicalAudit.warningCount} warning finding(s) across ${physicalAudit.evaluatedPoseCount} pose(s)`);
    }
    if (physicalAudit.poseCoverage?.status === 'partial' && physicalAudit.poseCoverage.measuresAttachments) {
      console.warn(`⚠️ Three.js model ${id} physical audit: clip pose budget of ${physicalAudit.poseCoverage.budget} exhausted, some clip poses were not measured`);
    }
    if (materialPlausibility.warningCount > 0) {
      console.warn(`⚠️ Three.js model ${id} material plausibility: ${materialPlausibility.warningCount} of ${materialPlausibility.matchedMaterialCount} recognized material(s) carry values their substance does not support`);
    }
    if (animation.animated) {
      console.log(`🎬 Three.js model ${id} declares ${animation.clipCount} clip(s) over ${animation.movingPartCount} moving part(s), longest ${animation.longestClipSeconds}s`);
    }
    if (animation.warningCount > 0) {
      console.warn(`⚠️ Three.js model ${id} clip playback: ${animation.warningCount} warning finding(s)`);
    }
    if (rig.articulationReady) {
      console.log(`🦴 Three.js model ${id} declares an articulation graph: ${rig.jointCount} joint(s), ${rig.socketCount} pivot socket(s)`);
    }
  } catch (error) {
    await runMetaWrite;
    // Stop and Delete abort the signal; a deleted record ends the run the same way.
    // Neither is a failure worth stderr.
    const stopped = signal.aborted || (await store.getModel(id, { includeDeleted: true }).catch(() => null))?.deleted;
    if (stopped) {
      console.log(`🛑 Three.js model generation stopped for ${id}`);
      await recordCancellation(id, operationId, lastRunMeta);
    } else {
      console.error(`❌ Three.js model generation failed for ${id}: ${cleanError(error)}`);
      await failGeneration(id, operationId, error, lastRunMeta);
    }
  } finally {
    activeControllers.delete(operationId);
    activeOperations.delete(operationId);
  }
}

export const listModels = store.listModels;
export const getModel = store.getModel;

/** Abort an active run's provider request; false when no run holds that operation. */
function abortOperation(operationId) {
  const controller = operationId ? activeControllers.get(operationId) : null;
  if (!controller) return false;
  controller.abort();
  return true;
}

/** Stop the model's active generation. `{ ok: false }` when none is running. */
export async function cancelModelGeneration(id) {
  const current = await store.getModel(id);
  return { ok: abortOperation(current?.status === 'generating' ? current.generationOperationId : null) };
}

// Deleting aborts the active run first so the provider stops working for a record
// that no longer exists.
export async function deleteModel(id) {
  const current = await store.getModel(id, { includeDeleted: true });
  abortOperation(current?.generationOperationId);
  return store.deleteModel(id);
}

export async function createModel(input) {
  const sourcePath = resolveGalleryImage(input.filename);
  if (!sourcePath) {
    throw new ServerError('Gallery image not found', { status: 400, code: 'GALLERY_IMAGE_NOT_FOUND' });
  }
  await resolveProvider(input.providerId);
  resolveReferenceImages(input.referenceImages);
  const created = await store.createModel(input);
  return startGeneration(created.id, {
    providerId: input.providerId,
    model: input.model,
    effort: input.effort,
    prompt: input.prompt,
    family: input.family,
    referenceImages: input.referenceImages,
  });
}

export async function startGeneration(id, {
  providerId,
  model,
  effort,
  prompt,
  family,
  referenceImages,
  feedback = '',
} = {}) {
  const current = await store.getModel(id);
  if (!current) throw new ServerError('Three.js model not found', { status: 404, code: 'NOT_FOUND' });
  if (current.status === 'generating' || (current.generationOperationId && activeOperations.has(current.generationOperationId))) {
    throw new ServerError('This model is already generating', { status: 409, code: 'MODEL_BUSY' });
  }

  const effectiveProviderId = providerId || current.providerId;
  const provider = await resolveProvider(effectiveProviderId);
  const sourcePath = resolveGalleryImage(current.sourceImage?.filename);
  if (!sourcePath) {
    throw new ServerError('The source gallery image is no longer available', { status: 409, code: 'GALLERY_IMAGE_NOT_FOUND' });
  }

  // Absent keeps the stored list; an explicit (possibly empty) array replaces it.
  const effectiveReferences = referenceImages === undefined
    ? (Array.isArray(current.referenceImages) ? current.referenceImages : [])
    : referenceImages;
  const references = resolveReferenceImages(effectiveReferences);
  const imagePaths = [sourcePath, ...references.map((ref) => ref.path)];

  const operationId = randomUUID();
  const startedAt = new Date().toISOString();
  const effectivePrompt = prompt ?? current.prompt ?? '';
  // A refinement the user did not steer aims at what the last pass measurably
  // got wrong — the promises it did not build, the identity parts it built
  // without a cross-section, the parts it modelled inside each other, and the
  // materials whose values contradict the substance they are named for —
  // instead of a generic "improve it" — plus, for a model that declared clips,
  // the ways a well-formed clip still plays badly. All are sent when all fired:
  // they are independent defects with independent remedies.
  const effectiveFeedback = (feedback || '').trim() || [
    buildThreejsCoverageFeedback(current.coverage),
    buildThreejsFlatnessFeedback(current.flatness),
    buildThreejsPenetrationFeedback(current.penetration),
    buildThreejsPhysicalAuditFeedback(current.physicalAudit),
    buildThreejsMaterialFeedback(current.materialPlausibility),
    buildThreejsAnimationFeedback(current.animation),
  ].filter(Boolean).join('\n\n');
  // Absent (`undefined`) keeps whatever the record already had; an explicit
  // `null` — what the picker's "Default effort" choice sends — clears it.
  const requestedEffort = effort === undefined ? (current.effort || null) : (effort || null);
  // Persist what will ACTUALLY run, not what was asked for. The picker hides the
  // effort control for a provider/model with no tiers but keeps its last value,
  // so an unhonored level would otherwise be stored and rendered ("high effort")
  // for a run that never used one — with no way to clear it. resolveCliEffort
  // returns null for API/effort-less providers and clamps an out-of-range level
  // to the tier the chosen model really has, matching the CLI arg builders.
  const effectiveEffort = resolveCliEffort(requestedEffort, provider, model || provider.defaultModel || null);
  // Absent keeps the record's stored family; the picker's "General" choice sends
  // the explicit `general` id, which is a real value rather than a clear — it is
  // how the user turns a checklist back OFF for the next pass.
  const effectiveFamily = family === undefined
    ? (current.family || GENERAL_FAMILY_ID)
    : (family || GENERAL_FAMILY_ID);
  const generationPrompt = buildThreejsGenerationPrompt({
    sourcePath,
    references,
    name: current.name,
    prompt: effectivePrompt,
    currentSpec: current.spec,
    feedback: effectiveFeedback,
    family: effectiveFamily,
  });
  activeOperations.set(operationId, id);
  const controller = new AbortController();
  activeControllers.set(operationId, controller);
  let next;
  try {
    next = await store.mutateModel(id, (fresh) => {
      if (fresh.status === 'generating') {
        throw new ServerError('This model is already generating', { status: 409, code: 'MODEL_BUSY' });
      }
      return {
        ...fresh,
        prompt: effectivePrompt,
        providerId: provider.id,
        model: model || provider.defaultModel || null,
        effort: effectiveEffort,
        family: effectiveFamily,
        referenceImages: effectiveReferences,
        status: 'generating',
        error: null,
        generationOperationId: operationId,
        runs: trimRuns([
          ...(Array.isArray(fresh.runs) ? fresh.runs : []),
          {
            operationId,
            status: 'running',
            providerId: provider.id,
            model: model || provider.defaultModel || null,
            effort: effectiveEffort,
            family: effectiveFamily,
            images: [current.sourceImage.filename, ...effectiveReferences.map((ref) => ref.filename)],
            feedback: effectiveFeedback || null,
            startedAt,
            completedAt: null,
            runId: null,
            error: null,
          },
        ]),
      };
    });
  } catch (error) {
    activeControllers.delete(operationId);
    activeOperations.delete(operationId);
    throw error;
  }

  setImmediate(() => {
    void activeOperations.run(operationId, () => executeGeneration({
      id,
      operationId,
      provider,
      requestedModel: model,
      requestedEffort: effectiveEffort,
      imagePaths,
      prompt: generationPrompt,
      family: effectiveFamily,
      signal: controller.signal,
    }));
  });
  return next;
}

export async function getModelSource(id) {
  const model = await store.getModel(id);
  if (!model) throw new ServerError('Three.js model not found', { status: 404, code: 'NOT_FOUND' });
  if (!model.spec) {
    throw new ServerError('This model does not have a generated scene yet', { status: 409, code: 'MODEL_NOT_READY' });
  }
  return {
    filename: `${model.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'procedural-model'}.js`,
    source: buildThreejsFactorySource(model.spec),
  };
}

export { recoverInterruptedThreejsModels as recoverInterruptedModels } from '../modelRecovery.js';
