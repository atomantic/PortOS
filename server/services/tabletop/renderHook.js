/**
 * Tabletop component render hook — files a completed `tabletopComponent`-tagged image job onto its component.
 *
 * Serialized per game and newest-wins per component, so a re-render that
 * finished out of order cannot overwrite a newer image. A job that ends
 * without a file (`failed` / `canceled`) is recorded on the component too, so
 * its status does not stay "queued" forever. The records module loads at
 * completion time, not at boot (server/AGENTS.md "Import scoping").
 */

import { createMediaJobImageHook } from '../mediaJobImageHook.js';

// One shared load: a failed + canceled pair can fire in the same tick. A
// rejected load is forgotten so a transient failure doesn't poison later events.
let recordsModule = null;
const records = () => (recordsModule ||= import('./records.js').catch((err) => { recordsModule = null; throw err; }));

const hook = createMediaJobImageHook({
  label: 'tabletop component',
  initLog: '🎲 Tabletop component render hook initialized',
  tagKey: 'tabletopComponent',
  identify: (tag, job) => (typeof tag?.gameId === 'string' && typeof tag?.componentId === 'string'
    ? { gameId: tag.gameId, componentId: tag.componentId, jobId: job?.id || null }
    : null),
  serializeKey: ({ gameId }) => gameId,
  sceneKey: ({ gameId, componentId }) => `${gameId}:${componentId}`,
  describe: ({ gameId, componentId }) => `${gameId}/${componentId}`,
  attach: async ({ gameId, componentId, filename, jobId }) => {
    const { attachComponentRender } = await records();
    return attachComponentRender({ gameId, componentId, filename, jobId });
  },
  onAttached: ({ gameId, componentId }, component) => {
    console.log(`🎲 tabletop component ${gameId}/${componentId} ← ${component.primaryImageRef}`);
  },
  deliverRestartFailures: true,
  onTerminal: async (ctx, status, job) => {
    const { markComponentRenderTerminal } = await records();
    return markComponentRenderTerminal(ctx, status, job.error || null);
  },
});

export function initTabletopRenderHook() {
  hook.init();
}

export const __testing = hook.__testing;
