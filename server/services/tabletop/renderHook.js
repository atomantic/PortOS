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

// Same shape as `isValidTabletopId` in store.js. Duplicated here so the hook
// module does not import the record store at boot (server/AGENTS.md import scoping).
const GAME_ID = /^tabletop-[A-Za-z0-9-]{1,80}$/;
// Component ids are minted as `cmp-<uuid>`. Slashes and dots stay out so a tag
// cannot name a path.
const COMPONENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

/** The component a `tabletopComponent` tag names, or null when the tag is not one of ours. */
export function tabletopRenderIdentity(tag, job) {
  if (typeof tag?.gameId !== 'string' || !GAME_ID.test(tag.gameId)) return null;
  if (typeof tag?.componentId !== 'string' || !COMPONENT_ID.test(tag.componentId)) return null;
  return { gameId: tag.gameId, componentId: tag.componentId, jobId: typeof job?.id === 'string' && job.id ? job.id : null };
}

const hook = createMediaJobImageHook({
  label: 'tabletop component',
  initLog: '🎲 Tabletop component render hook initialized',
  tagKey: 'tabletopComponent',
  identify: (tag, job) => tabletopRenderIdentity(tag, job),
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
