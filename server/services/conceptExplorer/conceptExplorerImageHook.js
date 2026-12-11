/**
 * Concept Explorer completion hook: for each finished image job tagged
 * `params.conceptExplore`, records the lineage (the image it branched from,
 * its variation line and idea) on the rendered image's gallery sidecar.
 * Server-side, so an option still joins its tree in media history after the
 * user navigated away.
 */

import { createMediaJobImageHook } from '../mediaJobImageHook.js';
import { EXPLORE_TAG, exploreLineage } from '../../lib/conceptExplorer/conceptExplorer.js';

const hook = createMediaJobImageHook({
  label: 'concept explorer option',
  initLog: '🧭 Concept explorer lineage hook initialized',
  tagKey: EXPLORE_TAG,
  identify: (tag) => (exploreLineage({ explore: tag }) ? { tag } : null),
  serializeKey: ({ filename }) => filename,
  describe: ({ tag }) => `${tag.kind}/${tag.round || 'round'}`,
  attach: async ({ filename, tag }) => (await import('./conceptExplorer.js')).recordExploreLineage(filename, tag),
  onAttached: ({ filename }, lineage) => {
    console.log(`🧭 Concept explorer option ${filename} ← ${lineage.parent || 'new start'}`);
  },
});

export function initConceptExplorerImageHook() {
  hook.init();
}

// Test-only reset so suites that re-init can do so cleanly.
export const __testing = hook.__testing;
