// `imageThumbnailSrc(src)` maps a gallery image (`/data/images/x.png|jpg|jpeg|webp`) or video poster
// or publish-kit frame (`/data/video-thumbnails/x.jpg|png`) to its on-demand 512px WebP, else null.
//
// `galleryTileSources(filenames)` orders each gallery filename's WebP derivative before its original
// for walk-back tile chains; `<MediaImage thumbnail>` applies the same order to one src. Used by
// catalog, Creative Library, mood board, universe/series and entry/deck card tiles so lists don't pull
// multi-MB originals.
//
// The served 512px WebP derivative of a gallery PNG (`/data/images/x.png` →
// `/data/image-thumbnails/x.webp`) or of a video-thumbnails poster/frame (`/data/video-thumbnails/x.jpg|png` →
// `/data/video-poster-thumbnails/x.webp`), generated on first request, or null when
// `src` is neither. Callers keep the original as the fallback.
export function imageThumbnailSrc(src) {
  const value = typeof src === 'string' ? src : '';
  const image = /^\/data\/images\/([^/?#]+)\.(?:png|jpe?g|webp)$/i.exec(value);
  if (image) return `/data/image-thumbnails/${image[1]}.webp`;
  const poster = /^\/data\/video-thumbnails\/([^/?#]+)\.(?:jpg|png)$/i.exec(value);
  return poster ? `/data/video-poster-thumbnails/${poster[1]}.webp` : null;
}

// The address of the frame that starts `sec` into a clip, or null when the file is not an MP4: the server cuts
// frames out of an MP4 only (`ensureVideoPosterThumbnail`). It counts tenths of a second and gives the first frame
// at or after them, and nothing past the start of the last frame, so the tenths round down.
export function videoFramePosterSrc(filename, sec) {
  const [, stem] = /^(.+)\.mp4$/i.exec(filename ?? '') ?? [];
  return stem ? `/data/video-poster-thumbnails/${encodeURIComponent(stem)}.at-${Math.max(0, Math.floor(sec * 10 + 1e-6))}.webp` : null;
}

// A shot tile can fall back to the clip's ordinary poster when a timed frame is unavailable.
export function videoFramePosterFallbackSrc(src) {
  const frame = /^\/data\/video-poster-thumbnails\/([^/?#]+)\.at-\d+\.webp$/.exec(src ?? '');
  return frame ? `/data/video-thumbnails/${frame[1]}.jpg` : null;
}

// `imageCoverSrc(src)` maps a gallery image to its on-demand 1920px WebP cover for full-bleed
// display (`/data/images/x.png` → `/data/image-covers/x.webp`), else null. Callers keep the original as the fallback.
export function imageCoverSrc(src) {
  const image = /^\/data\/images\/([^/?#]+)\.(?:png|jpe?g|webp)$/i.exec(typeof src === 'string' ? src : '');
  return image ? `/data/image-covers/${image[1]}.webp` : null;
}

// Load order for gallery filenames shown as small tiles: each file's WebP
// derivative, then its original, before moving on to the next filename.
export function galleryTileSources(filenames) {
  return filenames.flatMap((name) => {
    const original = `/data/images/${name}`;
    const thumb = imageThumbnailSrc(original);
    return (thumb ? [thumb, original] : [original]).map((src) => ({ name, src }));
  });
}
