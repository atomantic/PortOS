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

import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { composeTabletopRenderPrompt, tabletopComponentInFlightJobId, tabletopRenderSize } from '../../lib/tabletop/tabletopTemplates.js';
import { ServerError } from '../../lib/errorHandler.js';
import { renderRecordParts } from '../recordPartRenders.js';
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
  const game = await requireTabletopGame(gameId);
  const targets = selectComponentsToRender(game.components, { componentIds, onlyMissing });
  if (!targets.length) {
    throw new ServerError('No components to render — give components an art prompt first.', { status: 400, code: 'TABLETOP_NO_RENDERABLE_COMPONENTS' });
  }

  const { mode, jobIds } = await renderRecordParts({
    record: game, request: { mode: requestedMode, model }, target: RENDER_TARGET.TABLETOP, parts: targets,
    refusal: {
      message: 'Board game renders need a queueable image backend — pin one on the game or in Media Gen Settings → Defaults',
      code: 'TABLETOP_BACKEND_UNSUPPORTED',
    },
    owner: 'tabletop', noun: 'component renders', idKey: 'componentId',
    saveStamps: (stamps) => markComponentsRenderQueued(game.id, stamps),
    jobParams: (component) => ({
      ...composeTabletopRenderPrompt(game, component),
      ...tabletopRenderSize(component),
      // Destination tag the completion hook files the render by.
      tabletopComponent: { gameId: game.id, componentId: component.id },
    }),
  });
  console.log(`🎲 tabletop render "${game.name}": ${jobIds.length} component(s) queued mode=${mode}`);
  return {
    mode,
    jobs: targets.map((component, index) => ({ componentId: component.id, jobId: jobIds[index] })),
    skipped: game.components.length - targets.length,
  };
}
