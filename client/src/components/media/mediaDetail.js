import { isValidKey } from '../../../../server/lib/mediaItemKey.js';
import { getGalleryImages, getVideoHistoryItem, listImageVariants } from '../../services/apiImageVideo';
import { normalizeImage, normalizeVideo } from './normalize';

/**
 * Full-record reads for a normalized media item, shared by the lightbox's lazy
 * hydration (`useHydratedPreviewRoute`) and by actions that hand a record's
 * prompt/settings to a generator (`useMediaPreviewActions`).
 *
 * An item from a compact gallery list (`item.compact`, #8292) carries only a
 * prompt PREVIEW. Nothing may edit that preview or pass it on as the prompt —
 * `hydrateMediaItem` is the one way to turn such an item into the real record.
 */

// What the record is looked up BY: images by filename, videos by history id.
// An item with neither (a synthetic entry backed by no gallery record) has
// nothing to hydrate from.
export function mediaRecordRef(item) {
  if (item?.kind === 'image' && item.filename) return item.filename;
  if (item?.kind === 'video' && item.id) return item.id;
  return null;
}

// The response identifies the analyzed source, not whichever item the viewer
// currently has open (the analyzer can select a different source).
export function savedAnalysisPrompt(result) {
  const saved = result?.assetPromptSaved;
  if (!saved || typeof saved.prompt !== 'string' || !saved.prompt.trim()) return null;
  if (saved.kind === 'image' && saved.filename) return { item: { kind: 'image', filename: saved.filename, key: `image:${saved.filename}` }, prompt: saved.prompt };
  if (saved.kind === 'video' && saved.id) return { item: { kind: 'video', id: saved.id, filename: saved.filename, key: `video:${saved.id}` }, prompt: saved.prompt };
  return null;
}

// Synthetic items can use the preview alone. Board items accept HTTP(S)
// and single-slash app paths.
export function resolveMoodBoardPin(item) {
  const { key, previewUrl } = item ?? {};
  const mediaKey = isValidKey(key) ? key : null;
  const thumbUrl = typeof previewUrl === 'string' && /^(https?:\/\/|\/(?!\/))/.test(previewUrl)
    ? previewUrl
    : null;
  return mediaKey || thumbUrl ? { mediaKey, thumbUrl } : null;
}

// The media-annotations key (star/rating/note) for a viewer item. Gallery
// media keep their `image:`/`video:` key. A file under /data/image-refs (a
// reference sheet or upload-only reference) has no gallery record, and pages
// give it a page-local key (`catalog-image:image-refs:…`, `canon-sheet:…`), so
// it is annotated as `image-ref:<file>`: valid on the server and never shared
// with a same-named gallery image.
export function mediaAnnotationKey(item) {
  const match = /^\/data\/image-refs\/([^/?#]+)$/.exec(item?.previewUrl || '');
  if (match) {
    try { return `image-ref:${decodeURIComponent(match[1])}`; } catch { return null; }
  }
  return item?.key ?? null;
}

// GET /image-gen/:filename/variants read in flight, keyed by filename. This
// hydration module (`fetchMediaRecord`, below) and `useImageVariants` (the
// lightbox's original-vs-cleaned toggle) both want this SAME group the
// instant a preview opens — the group always carries the opened filename's
// own full record — and their effects commit in the same React flush, so a
// plain fetch from each site would transfer the same ~group twice (#8341).
// De-duped only while in flight, not cached past resolution: a later reopen
// asks the server fresh.
const variantGroupRequests = new Map();

/**
 * Raw (unnormalized) variant-group read for one image filename, shared across
 * every caller that wants it for the same open. Rejects like the underlying
 * `listImageVariants` call; callers decide their own fallback.
 */
export function fetchImageVariantGroup(filename) {
  if (!filename) return Promise.resolve(null);
  let request = variantGroupRequests.get(filename);
  if (!request) {
    request = listImageVariants(filename)
      .then((result) => (Array.isArray(result?.items) ? result.items : null))
      .finally(() => {
        if (variantGroupRequests.get(filename) === request) variantGroupRequests.delete(filename);
      });
    variantGroupRequests.set(filename, request);
  }
  return request;
}

function fetchGalleryLookup(ref) {
  return getGalleryImages([ref], { silent: true })
    .then((list) => (Array.isArray(list) ? list : []).find((i) => i?.filename === ref) || null);
}

/**
 * Resolves the stored record, or null when the server holds none. An image
 * routes through the shared variant-group read first — that group always
 * carries the opened filename's own record — so the lightbox costs exactly
 * one full-record transfer instead of a separate `gallery/lookup` PLUS the
 * `variants` read `MediaPreview` makes for the original-vs-cleaned toggle.
 * Falls back to `gallery/lookup` when the variants read fails, or when the
 * group resolves without the filename (not indexed). Videos have no variants
 * endpoint and always use the history read.
 */
export function fetchMediaRecord(kind, ref) {
  if (kind === 'video') return getVideoHistoryItem(ref, { silent: true });
  return fetchImageVariantGroup(ref)
    .then((items) => (items || []).find((item) => item?.filename === ref) || fetchGalleryLookup(ref))
    .catch(() => fetchGalleryLookup(ref));
}

/**
 * Merge a fetched record over the host's item. The record wins on every field
 * it carries; the host's `key` is kept outright, since prev/next nav and the
 * annotation lookup match on it. So is a listed `hidden`: Hide updates the row,
 * not the record read when the item was opened.
 */
export function mergeMediaRecord(item, record) {
  const normalize = item.kind === 'video' ? normalizeVideo : normalizeImage;
  // A host label may stand in for a record with no prompt — but never a
  // compact preview, which is a truncation of text the record itself lacks.
  const fallbackPrompt = item.compact ? undefined : item.prompt;
  const merged = normalize({ ...record, prompt: record.prompt || fallbackPrompt });
  return {
    ...merged,
    key: item.key,
    hidden: item.hidden ?? merged.hidden,
    negativePrompt: merged.negativePrompt || (item.compact ? null : item.negativePrompt) || null,
    // A host may point at a file the normalizer can't address from the record
    // alone — a video-history entry with no thumbnail still has the host's
    // job-scoped poster.
    previewUrl: merged.previewUrl || item.previewUrl || null,
    downloadUrl: merged.downloadUrl || item.downloadUrl || null,
  };
}

/**
 * The complete item for an action that reads prompt/settings. A full item is
 * returned as-is; a compact one is hydrated, and a failed or empty lookup
 * throws rather than falling back to the preview.
 */
export async function hydrateMediaItem(item) {
  if (!item?.compact) return item;
  const ref = mediaRecordRef(item);
  const record = ref ? await fetchMediaRecord(item.kind, ref) : null;
  if (!record) throw new Error('Full media details are unavailable');
  return mergeMediaRecord(item, record);
}
