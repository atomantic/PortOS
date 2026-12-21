import { createContext, useContext, useEffect, useState } from 'react';
import { shotImageUrl, shotPreviewImageUrl } from './sceneImageTreatmentUrls.js';

// Past this stage width the 1920px derivative would be upscaled, so the original draws instead.
export const PREVIEW_COVER_MAX_WIDTH = 1920;

// True once the element is wider than the cover derivative; the docked preview stays on it.
export function useWiderThanCover(ref) {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => setWide(el.clientWidth > PREVIEW_COVER_MAX_WIDTH));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return wide;
}

// Whether the preview draws shot stills at full size (the stage is wider than the cover derivative).
export const FullSizeStillsContext = createContext(false);

export function useShotStillUrl() {
  const fullSize = useContext(FullSizeStillsContext);
  return fullSize ? shotImageUrl : shotPreviewImageUrl;
}

// A preview still: the derivative, falling back to the original if it fails to load.
export default function PreviewStill({ projectId, scene, imageId, alt = '', ...rest }) {
  const urlFor = useShotStillUrl();
  const src = urlFor(projectId, scene, imageId);
  const original = shotImageUrl(projectId, scene, imageId);
  const [failed, setFailed] = useState(null);
  const useOriginal = failed === src;
  return (
    <img {...rest} alt={alt} src={useOriginal ? original : src} onError={useOriginal || src === original ? undefined : () => setFailed(src)} />
  );
}
