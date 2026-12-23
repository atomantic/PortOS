import { useCallback, useMemo } from 'react';
import useHydratedPreviewRoute from '../../../hooks/useHydratedPreviewRoute.js';
import buildMusicVideoPreviewItems from '../buildMusicVideoPreviewItems.js';
import useTakePrompt from './useTakePrompt.js';

/**
 * The workspace's shared lightbox: every still and clip of the open video, addressed by `?preview=`.
 *
 * A take its shot does not use opens without its prompt (#25799), so opening one reads that shot's takes. The
 * file's gallery record still wins, as for every other item. While neither has answered the item stays
 * `compact`, which withholds the lightbox's prompt actions instead of offering them an unknown prompt.
 */
export default function useMusicVideoPreview(project, finalVideoSrc, blenderShots, blenderRenders) {
  const previewItems = useMemo(() => buildMusicVideoPreviewItems(project, finalVideoSrc, { manifest: { shots: blenderShots }, renders: blenderRenders }),
    [project, finalVideoSrc, blenderShots, blenderRenders]);
  const [hydrated, setPreview] = useHydratedPreviewRoute(previewItems);
  const openPreview = useCallback((key) => {
    const match = key && previewItems.find((item) => item.key === key);
    if (match) setPreview(match);
  }, [previewItems, setPreview]);

  const omitted = useMemo(() => previewItems.find((item) => item.key === hydrated?.key)?.promptOmittedFrom ?? null, [previewItems, hydrated?.key]);
  const { prompt, failed } = useTakePrompt(project?.id, omitted?.sceneId, omitted?.takeId);
  const preview = useMemo(() => {
    const recordPrompt = hydrated && !hydrated.compact && hydrated.prompt !== '(no prompt)';
    if (!omitted || recordPrompt) return hydrated;
    return prompt === undefined
      ? { ...hydrated, compact: true, detailError: failed, prompt: undefined }
      : { ...hydrated, compact: false, detailError: false, prompt };
  }, [hydrated, omitted, prompt, failed]);
  return { previewItems, preview, setPreview, openPreview };
}
