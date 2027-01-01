/**
 * Attach a finished image or clip to the creative sketch that asked for it.
 *
 * A job tagged `params.creativeSketch = { sketchId }` settles that sketch: `ready` with its media
 * key, or `failed` with the reason. The write happens on the server, so it lands with no page open.
 */
import { createMediaJobImageHook } from './mediaJobImageHook.js';
import { settleSketch } from './creativeSketches/store.js';
import { surfaceCommissionSetFailed } from './creativeCommissions/surface.js';

const sketchHook = (config) => createMediaJobImageHook({
  label: `creative sketch ${config.kind}`,
  initLog: `🎨 Creative sketch ${config.kind} hook initialized`,
  tagKey: 'creativeSketch',
  identify: (tag) => (typeof tag?.sketchId === 'string' ? { sketchId: tag.sketchId } : null),
  serializeKey: ({ sketchId }) => sketchId,
  describe: ({ sketchId }) => sketchId,
  attach: ({ sketchId, mediaKey }) => settleSketch(sketchId, { status: 'ready', mediaKey }),
  onAttached: ({ sketchId }, { media_key: mediaKey }) => console.log(`🎨 Creative sketch ${sketchId.slice(0, 8)} ready ← ${mediaKey}`),
  // Restart-failed jobs reach onTerminal; the handler only writes bookkeeping.
  deliverRestartFailures: true,
  onTerminal: async ({ sketchId }, status, job) => {
    const sketch = await settleSketch(sketchId, {
      status: 'failed', failureReason: status === 'canceled' ? 'The render was canceled.' : job.error || 'The render failed.',
    });
    // A cancel is the user's own doing, a pause among them, so it is not announced.
    if (sketch && status !== 'canceled') await surfaceCommissionSetFailed(sketch);
  },
  ...config,
});

const hooks = [
  sketchHook({
    kind: 'image',
    extractResult: ({ result }) => (result?.filename ? { mediaKey: `image:${result.filename}` } : null),
  }),
  sketchHook({
    kind: 'video',
    extractResult: (job) => ({ mediaKey: `video:${job.result?.generationId || job.id}` }),
  }),
];

export function initCreativeSketchRenderHook() {
  hooks.forEach(hook => hook.init());
}

// Test-only: await every accepted completion, and let a suite init again.
export const __testing = {
  reset: () => hooks.forEach(hook => hook.__testing.reset()),
  settled: () => Promise.all(hooks.map(hook => hook.__testing.settled())),
};
