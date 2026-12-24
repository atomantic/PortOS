/**
 * `usePreviewRoute` plus a lazy single-item lookup of the OPEN preview's gallery record (image sidecar
 * or video-history entry), merged over the host's item.
 *
 * A compact list item (`item.compact`) never falls back to its prompt preview; a failed lookup marks
 * it `detailError`. Use when: Media History's compact grid, and any page that owns its own media refs
 * and composes a styled prompt on the way out (pipeline canon refs, music-video scenes, deck cards) —
 * otherwise the lightbox shows a label the renderer never saw. Use eager `useGallerySidecars` when the
 * page needs records for more than the lightbox.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import usePreviewRoute from './usePreviewRoute';
import { useSocketEvent } from './useSocketEvent';
import { fetchMediaRecord, mediaRecordRef, mergeMediaRecord } from '../components/media/mediaDetail';

/**
 * `usePreviewRoute` plus lazy hydration of the OPEN item from its gallery
 * record — the image sidecar (`/image-gen/gallery/lookup`) or the video-history
 * entry.
 *
 * A page that owns its own media references composes a styled prompt on the way
 * out (universe/series style clause, project style suffix, deck style) and then
 * rebuilds a bare display label on the way back in. The lightbox then shows
 * wording that never reached the renderer, and Refine / Remix / Send to Video
 * open with that wrong prompt. The record written at render time is the only
 * thing that knows what was actually sent — along with the lineage fields
 * `MediaLightbox` needs for the original-vs-cleaned toggle and the
 * regen/watermark labels (`cleanedFrom`, `regenerated`, `watermarkRemoved`,
 * `renderMs`, `loraNames`, …), which a hand-rolled item shape drops.
 *
 * Hydrating lazily at this shared seam covers every `MediaPreview` host at once
 * and costs one single-item lookup when the modal opens, instead of a
 * whole-list POST on every page load. A page that needs records for more than
 * the lightbox (Universe Builder reads them for thumbs) still wants the eager
 * `useGallerySidecars` map.
 *
 * One item is the wrong unit for anything set-level, so the variant toggle is
 * no longer built from this at all: `MediaPreview` asks the server for the
 * open image's lineage (`useImageVariants`), which answers both directions from
 * either end. Substituting the hydrated preview into the scanned list remains
 * the fallback while that lookup is in flight or after it fails (#7346).
 *
 * The record wins on every field it carries; the host's item is the fallback,
 * and its `key` is kept outright — prev/next nav (`usePreviewNavigation`) and the
 * annotation lookup both match on it, so a key that drifted from the list would
 * silently disable both.
 *
 * A compact list item (`item.compact`, #8292) carries only a prompt preview,
 * so for it a failed or empty lookup is not a quiet miss: the returned preview
 * stays `compact` and gains `detailError: true`, and closing then reopening it
 * retries. The lightbox withholds prompt editing while an item is compact.
 *
 * Same `[preview, setPreview, missing]` shape as `usePreviewRoute`; `options` passes
 * straight through (`paramName`, `resolveItem`).
 */
export default function useHydratedPreviewRoute(items, options) {
  const [preview, setPreview, missing] = usePreviewRoute(items, options);
  // An item with no filename/id (a synthetic entry backed by no gallery
  // record) has nothing to hydrate from and passes through untouched.
  const kind = preview?.kind;
  const ref = mediaRecordRef(preview);
  const compact = !!preview?.compact;
  // Cache the fetched records, not the merged items: the host's item identity
  // can change between opens (a re-render rebuilding the list) while the record
  // for a given filename/id does not.
  const [records, setRecords] = useState(() => new Map());
  // Compact items whose lookup failed or found nothing — cleared on retry.
  const [failed, setFailed] = useState(() => new Set());
  // Every key already ATTEMPTED — hits and misses alike, so a legacy render
  // that has no record, or one whose lookup 404s, is asked for once rather than
  // on every reopen. Held in a ref so the effect can read it without taking the
  // map as a dependency and re-running on its own result (`useGallerySidecars`
  // does the same).
  const attemptedRef = useRef(new Set());
  const recordVersions = useRef(new Map());
  // Bumped when a server push names the open record, so the lookup effect re-runs.
  const [refetchTick, setRefetchTick] = useState(0);

  // A record changed server-side (hosted-copy deletion, visibility, prompt edit
  // elsewhere) must not stay pinned by the cache. The stale record keeps
  // showing until the refetch lands so the pane does not flash empty.
  const lookupKey = `${kind}:${ref}`;
  const invalidate = () => {
    recordVersions.current.set(lookupKey, (recordVersions.current.get(lookupKey) || 0) + 1);
    attemptedRef.current.delete(lookupKey);
    setRefetchTick(n => n + 1);
  };
  useSocketEvent('media:history:changed', event => {
    if (event?.kind !== kind || !Array.isArray(event.ids) || !event.ids.includes(ref)) return;
    if (event.op === 'delete') {
      recordVersions.current.set(lookupKey, (recordVersions.current.get(lookupKey) || 0) + 1);
      // Gone server-side: nothing to refetch; fall back to the host item.
      setRecords((prev) => {
        if (!prev.has(lookupKey)) return prev;
        const next = new Map(prev);
        next.delete(lookupKey);
        return next;
      });
      attemptedRef.current.add(lookupKey);
      return;
    }
    invalidate();
  }, { enabled: !!ref, reconcile: invalidate });

  useEffect(() => {
    const lookupKey = `${kind}:${ref}`;
    if (!ref || attemptedRef.current.has(lookupKey)) return undefined;
    let cancelled = false;
    const version = recordVersions.current.get(lookupKey) || 0;
    setFailed((prev) => (prev.has(lookupKey) ? withoutKey(prev, lookupKey) : prev));
    const settle = (record, deleted = false) => {
      if (cancelled || version !== (recordVersions.current.get(lookupKey) || 0)) return;
      if (deleted) setRecords(prev => prev.has(lookupKey) ? withoutKey(prev, lookupKey) : prev);
      if (record) {
        attemptedRef.current.add(lookupKey);
        setRecords((prev) => new Map(prev).set(lookupKey, record));
      } else if (compact) {
        // Left unattempted so a reopen asks again.
        setFailed((prev) => new Set(prev).add(lookupKey));
      } else {
        // A full host item settles a failed lookup as a miss: non-fatal, and
        // the host's own label stands in for it.
        attemptedRef.current.add(lookupKey);
      }
    };
    fetchMediaRecord(kind, ref).then(record => settle(record, !record), error => settle(null, error?.status === 404));
    return () => { cancelled = true; };
  }, [kind, ref, compact, refetchTick]);

  const hydrated = useMemo(() => {
    const lookupKey = `${kind}:${ref}`;
    const record = ref ? records.get(lookupKey) : null;
    if (record) return mergeMediaRecord(preview, record);
    return preview?.compact && failed.has(lookupKey) ? { ...preview, detailError: true } : preview;
  }, [preview, kind, ref, records, failed]);

  return [hydrated, setPreview, missing];
}

function withoutKey(set, key) {
  const next = new Set(set);
  next.delete(key);
  return next;
}
