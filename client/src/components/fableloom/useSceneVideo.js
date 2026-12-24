import { useCallback } from 'react';
import useListResource from '../../hooks/useListResource';
import useVideoContext from '../../hooks/useVideoContext';
import { GENERATION_MODE_LABELS } from '../../../../server/lib/generationModes.js';
import { asFableLoomRenderPreferences } from '../../../../server/lib/fableLoom/fableLoomProduction.js';

// Loaded only for a loom with planned shots: the rule brings every hosted provider's catalog with it.
const loadClipRule = () => import('../../../../server/lib/video/shotClipLength.js').then(({ shotClipLength }) => [shotClipLength]);

const tenths = (seconds) => Math.round(seconds * 10) / 10;

/** "10 s clip", or both lengths when the clip is not as long as the planned shot. */
export function shotClipLabel({ shotSeconds, seconds }, provider = '') {
  const clip = `${tenths(seconds)} s clip${provider}`;
  if (tenths(seconds) === tenths(shotSeconds)) return clip;
  return `${tenths(shotSeconds)} s shot, ${clip}${seconds < shotSeconds ? ' (longest available)' : ''}`;
}

/**
 * What "Generate video" makes for one scene: `backend`, resolved as the batch resolves it (the loom's own
 * provider, local for a named local model, else the install default), and `clipLabel(node)`, which names that
 * provider and the clip's length. `provider` is its name alone, for the small canvas button. `backend` is null until the install default is known; `retry` reads it again.
 */
export default function useSceneVideo(loom) {
  const { videoMode, videoModel } = asFableLoomRenderPreferences(loom?.renderSettings);
  const { context, retry } = useVideoContext(Boolean(loom));
  const backend = videoMode || (videoModel ? 'local' : context?.defaultBackend) || null;
  const hasShots = Boolean(loom?.episodes?.some((episode) => episode.nodes?.some((node) => node.shot)));
  const { items: [clipLength] } = useListResource(loadClipRule, { enabled: hasShots });
  const provider = backend && (GENERATION_MODE_LABELS[backend] || backend);
  const model = context?.models.find(({ id }) => id === (videoModel || context.defaultModel));
  const clipLabel = useCallback((node) => {
    if (!backend) return null;
    const suffix = ` on ${provider}`;
    const shotSeconds = node.shot?.durationSeconds;
    const clip = clipLength?.(backend, shotSeconds, { model });
    return clip ? shotClipLabel({ shotSeconds, seconds: clip.seconds }, suffix) : `clip${suffix}`;
  }, [backend, clipLength, model, provider]);
  return { backend, provider, clipLabel, retry };
}
