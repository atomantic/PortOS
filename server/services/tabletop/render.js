/**
 * Tabletop component art renders: queue one image job per component through the shared media queue, tagged `tabletopComponent`.
 *
 * The completion hook (`renderHook.js`) files each finished gallery image back
 * onto its component even when no client is watching. The backend resolves
 * through the `RENDER_TARGET.TABLETOP` ladder: per-request mode → the game's
 * own `imageMode` / `imageModelId` pin → Media Gen Settings → Defaults →
 * the install-wide mode. Every queueable backend works, the External SD-API
 * one included (it queues with its own job params, as deck renders do).
 */

import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES } from '../../lib/generationModes.js';
import { RENDER_TARGET, recordRenderPin } from '../../lib/renderTargets.js';
import { composeTabletopRenderPrompt, tabletopComponentInFlightJobId, tabletopRenderSize } from '../../lib/tabletop/tabletopTemplates.js';
import { ServerError } from '../../lib/errorHandler.js';
import { markComponentsRenderQueued, requireTabletopGame } from './records.js';

/**
 * Which components a render request covers: an explicit id list, else all of
 * them; `onlyMissing` drops components that already have art or a render
 * already queued/running (queuing those again would duplicate jobs and
 * orphan the active one). Components with no art prompt are always skipped —
 * there is nothing to render.
 */
export function selectComponentsToRender(components, { componentIds, onlyMissing = false } = {}) {
  const wanted = Array.isArray(componentIds) && componentIds.length ? new Set(componentIds) : null;
  return components.filter((c) => {
    if (wanted && !wanted.has(c.id)) return false;
    if (!c.prompt) return false;
    if (onlyMissing && (c.imageRefs.length || tabletopComponentInFlightJobId(c))) return false;
    return true;
  });
}

/**
 * @returns {Promise<{ mode: string, jobs: Array<{ componentId: string, jobId: string }>, skipped: number }>}
 */
export async function renderTabletopComponents(gameId, { componentIds, onlyMissing = false, mode: requestedMode, model } = {}) {
  // Loaded on the first render request only: the route graph never needs the
  // queue, settings or image-gen dispatcher instantiated (server/AGENTS.md
  // "Import scoping").
  const [
    { enqueueJob, assertMediaQueueRoom, partialBatchAdmissionError }, { getSettings }, { resolveRenderTargetConfig },
    { resolveLocalImageModel }, { resolveImageCleaners },
  ] = await Promise.all([
    import('../mediaJobQueue/index.js'), import('../settings.js'), import('../imageGen/cloudProviderConfig.js'),
    import('../imageGen/prepareParams.js'), import('../../lib/image/imageCleanDefaults.js'),
  ]);
  const game = await requireTabletopGame(gameId);
  const targets = selectComponentsToRender(game.components, { componentIds, onlyMissing });
  if (!targets.length) {
    throw new ServerError('No components to render — give components an art prompt first.', { status: 400, code: 'TABLETOP_NO_RENDERABLE_COMPONENTS' });
  }

  const settings = await getSettings();
  const pin = recordRenderPin(game);
  const { mode, cloud } = resolveRenderTargetConfig(settings, RENDER_TARGET.TABLETOP, {
    mode: requestedMode,
    model,
    recordMode: pin.mode,
    recordModel: pin.modelId,
    fallbackMode: IMAGE_GEN_MODE.EXTERNAL,
    needsInputImages: false, // a component renders from its art prompt alone
  });
  if (!QUEUEABLE_IMAGE_MODES.includes(mode)) {
    throw new ServerError(
      'Board game renders need a queueable image backend — pin one on the game or in Media Gen Settings → Defaults',
      { status: 400, code: 'TABLETOP_BACKEND_UNSUPPORTED' },
    );
  }
  if (cloud && !cloud.enabled) throw cloud.disabledError;
  const localModel = mode === IMAGE_GEN_MODE.LOCAL
    ? resolveLocalImageModel(settings, { modelId: model || (pin.mode === IMAGE_GEN_MODE.LOCAL || !pin.mode ? pin.modelId : null) || undefined })
    : null;
  const { cleanC2PA, denoise } = resolveImageCleaners(undefined, settings, mode);
  const external = mode === IMAGE_GEN_MODE.EXTERNAL
    ? (await import('../imageGen/external.js')).externalImageJobParams(settings, {})
    : null;
  // Refuse a batch the queue cannot hold whole, before any job is queued.
  assertMediaQueueRoom(targets.length);

  const jobs = [];
  const stamps = [];
  for (const component of targets) {
    const { prompt, negativePrompt, promptAdditions } = composeTabletopRenderPrompt(game, component);
    const { width, height } = tabletopRenderSize(component);
    const base = {
      prompt,
      negativePrompt,
      promptAdditions,
      width,
      height,
      cleanC2PA,
      denoise,
      // Destination tag the completion hook files the render by.
      tabletopComponent: { gameId: game.id, componentId: component.id },
    };
    const params = cloud
      ? { ...cloud.jobParams, ...base }
      : external ? { ...external, ...base } : {
        mode,
        pythonPath: localModel?.pythonPath || null,
        ...(localModel?.selectedModel?.id ? { modelId: localModel.selectedModel.id } : {}),
        ...base,
      };
    // A refused admission mid-batch still stamps the components already
    // queued, so the editor shows the renders that will land.
    const { jobId } = await enqueueJob({ kind: 'image', params, owner: 'tabletop' }).catch(async (err) => {
      if (stamps.length) await markComponentsRenderQueued(game.id, stamps);
      throw partialBatchAdmissionError(err, { admitted: jobs.length, total: targets.length, noun: 'component renders' });
    });
    jobs.push({ componentId: component.id, jobId });
    stamps.push({ componentId: component.id, render: {
      jobId, status: 'queued', queuedAt: new Date().toISOString(), mode,
      model: cloud?.modelId || localModel?.selectedModel?.id || null, error: null,
    } });
  }
  await markComponentsRenderQueued(game.id, stamps);
  console.log(`🎲 tabletop render "${game.name}": ${jobs.length} component(s) queued mode=${mode}`);
  return { mode, jobs, skipped: game.components.length - targets.length };
}
