import { useCallback } from 'react';
import useListResource from '../../hooks/useListResource';
import { getVideoGenModelContext } from '../../services/apiImageVideo.js';
import { asFableLoomRenderPreferences } from '../../../../server/lib/fableLoom/fableLoomProduction.js';
import { sceneVideoBackend } from './sceneMediaRequests';

const tenths = (seconds) => Math.round(seconds * 10) / 10;

/** "10 s clip", or both lengths when the clip is not as long as the planned shot. */
export function shotClipLabel({ shotSeconds, seconds }) {
  const clip = `${tenths(seconds)} s clip`;
  if (tenths(seconds) === tenths(shotSeconds)) return clip;
  return `${tenths(shotSeconds)} s shot, ${clip}${seconds < shotSeconds ? ' (longest available)' : ''}`;
}

/** Labels the clip "Generate video" makes for a scene; null while unknown or when the scene has no planned shot. */
export default function useSceneClipLabel(loom) {
  const preferences = asFableLoomRenderPreferences(loom?.renderSettings);
  const backend = sceneVideoBackend(preferences);
  const { videoModel } = preferences;
  const hasShots = Boolean(loom?.episodes?.some((episode) => episode.nodes?.some((node) => node.shot)));
  // Loaded only for a loom with planned shots: the rule brings every hosted provider's catalog with it.
  const fetchRule = useCallback(async () => {
    const [{ shotClipLength }, local] = await Promise.all([
      import('../../../../server/lib/video/shotClipLength.js'),
      backend === 'local' ? getVideoGenModelContext({ silent: true }) : null,
    ]);
    const model = local?.models.find(({ id }) => id === (videoModel || local.defaultModel));
    return [(shotSeconds) => shotClipLength(backend, shotSeconds, { model })];
  }, [backend, videoModel]);
  const { items: [clipLength] } = useListResource(fetchRule, { enabled: hasShots });
  return useCallback((node) => {
    const shotSeconds = node.shot?.durationSeconds;
    const clip = clipLength?.(shotSeconds);
    return clip ? shotClipLabel({ shotSeconds, seconds: clip.seconds }) : null;
  }, [clipLength]);
}
