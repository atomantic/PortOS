/**
 * The one way to render a sprite asset (#2930).
 *
 * Every sprite is a transparent PNG on PortOS's near-black surfaces, so each
 * preview needs a checkerboard behind it and `image-rendering: pixelated` on
 * the art. Applying that per call site went wrong immediately: the checker
 * belongs on the BOX, not on the <img>, because `object-contain` letterboxes
 * the image and a background set on the img itself paints only the letterboxed
 * content area — leaving the surrounding gap unmarked. Sharing the style
 * object alone let each site re-derive (and get) that rule wrong, so the
 * element is shared instead.
 */

import { useState } from 'react';
import { checkerboardStyle, spriteAssetUrl, spriteThumbnailUrl, PIXELATED } from './spriteAssets.js';
import SpriteLightbox from './SpriteLightbox.jsx';

export default function SpritePreview({
  recordId,
  path,
  // Cache-busting token (#3020) for an asset that can be rewritten in place —
  // pass `assetVersionToken(asset)` when rendering a row from listSpriteAssets.
  // Omitted for a write-once/versioned path, which renders the bare URL.
  version,
  alt,
  className = '',
  imgClassName = 'w-full h-full object-contain',
  cell = 6,
  loading = 'lazy',
  // Opt in to click-to-enlarge: the checkerboard box becomes a button that
  // opens a SpriteLightbox. Off by default so a preview nested inside another
  // interactive element (e.g. a catalog card that's itself a button) stays a
  // plain <span> and never nests buttons.
  zoomable = false,
  // Tile surfaces request the server's bounded WebP derivative (#24846) instead of the full-resolution
  // original; the lightbox always opens the original. A derivative the server can't make falls back to it.
  thumbnail = false,
}) {
  const [zoomed, setZoomed] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const useThumb = thumbnail && !thumbFailed;
  const img = (
    <img
      src={useThumb ? spriteThumbnailUrl(recordId, path, version) : spriteAssetUrl(recordId, path, version)}
      onError={useThumb ? () => setThumbFailed(true) : undefined}
      alt={alt ?? path}
      loading={loading}
      className={imgClassName}
      style={PIXELATED}
    />
  );

  if (!zoomable) {
    return (
      <span className={`block overflow-hidden ${className}`} style={checkerboardStyle(cell)}>
        {img}
      </span>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setZoomed(true)}
        aria-label={`Enlarge ${alt || path}`}
        className={`block overflow-hidden cursor-zoom-in ${className}`}
        style={checkerboardStyle(cell)}
      >
        {img}
      </button>
      {zoomed && (
        <SpriteLightbox recordId={recordId} path={path} version={version} alt={alt} onClose={() => setZoomed(false)} />
      )}
    </>
  );
}
