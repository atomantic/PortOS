import { useMemo, useCallback, useEffect, useRef, useState } from 'react';
import MediaLightbox from './MediaLightbox';
import { computeImageVariantGroup } from './variants';
import { mediaAnnotationKey, mediaRecordRef, savedAnalysisPrompt } from './mediaDetail';
import useImageVariants from './useImageVariants';
import usePreviewNavigation from './usePreviewNavigation';
import { trimVideo, updateImagePrompt, updateVideoPrompt, updateVideoPoster } from '../../services/apiImageVideo';

// Thin wrapper around MediaLightbox that owns the consistent wiring every
// page repeated by hand: open/close, prev/next nav, and the annotation
// lookup/patch dance. Page-specific handlers pass through as-is.
//
// MediaLightbox already gates SendToVideo / Clean on `!isVideo` and
// Continue on `isVideo`. Remix works for both kinds — callers should
// dispatch by `item.kind` inside their handler (see useMediaPreviewActions).
//
// Nav props win over handlers (spread order) so a stray `onPrevious`/`onNext`
// in a caller can't accidentally shadow the wrapper's navigation contract.
//
// `paging` — a host over a paged list passes its `useGalleryPage` state, so
// Next goes on past the loaded rows (see usePreviewNavigation).
// `onClosedAt(key)` — the viewer closed on another item than it opened with;
// the host brings that item's card into view.
export default function MediaPreview({
  preview,
  setPreview,
  items,
  paging,
  onClosedAt,
  annotations,
  updateAnnotation,
  onPromptSaved,
  onPosterSaved,
  onTrimmed,
  onDelete,
  onToggleHidden,
  ...handlers
}) {
  const [promptOverride, setPromptOverride] = useState(null);
  const [posterOverride, setPosterOverride] = useState(null);
  const { navProps, listed, leave } = usePreviewNavigation({ items, preview, setPreview, paging });
  const visit = useRef(null);
  // The closing viewer returns focus to its opener as it unmounts, which is before this effect runs.
  useEffect(() => {
    const key = preview?.key;
    if (key) {
      visit.current = { opened: visit.current?.opened ?? key, last: key };
    } else if (visit.current) {
      const { opened, last } = visit.current;
      visit.current = null;
      if (last !== opened) onClosedAt?.(last);
    }
  }, [preview?.key, onClosedAt]);
  // `preview` is resolved from the URL and the host's item list. Keep a
  // successful prompt edit visible immediately even for a host that does not
  // own a mutable gallery list (the host callback still updates cards when it
  // has one). This is keyed to the media identity, never to the selection
  // itself, so the URL remains the source of truth for which item is open.
  useEffect(() => {
    setPosterOverride(current => current?.key === preview?.key ? current : null);
    setPromptOverride((current) => current?.key === preview?.key ? current : null);
  }, [preview?.key]);
  const promptedPreview = useMemo(() => {
    if (!preview || promptOverride?.key !== preview.key) return preview;
    const prompt = promptOverride.prompt;
    return {
      ...preview,
      prompt,
      raw: preview.raw ? { ...preview.raw, prompt: prompt === '(no prompt)' ? '' : prompt } : preview.raw,
    };
  }, [preview, promptOverride]);
  const displayedPreview = posterOverride?.key === promptedPreview?.key && promptedPreview
    ? { ...promptedPreview, ...posterOverride.patch, raw: { ...promptedPreview.raw, ...posterOverride.patch.raw } } : promptedPreview;
  const savePoster = useCallback(async (item, atSec) => {
    const result = await updateVideoPoster(item.id, atSec, { silent: true });
    const patch = { posterSec: result.posterSec, previewUrl: `/data/video-thumbnails/${result.thumbnail}`,
      raw: { thumbnail: result.thumbnail, posterSec: result.posterSec } };
    setPosterOverride({ key: item.key, patch });
    onPosterSaved?.(item, result);
    return result;
  }, [onPosterSaved]);
  // The trim writes a new gallery clip; only a host that can list it (and open
  // it) offers the control.
  const trimClip = useCallback(async (item, range) => {
    const { video } = await trimVideo(item.id, range, { silent: true });
    onTrimmed(video, item);
    return video;
  }, [onTrimmed]);
  // Original-vs-cleaned toggle, computed over the UNION of the host's items
  // and the image's fetched lineage — neither source alone is complete. The
  // host list misses a copy it never held (see useImageVariants), while the
  // fetched set misses one the user just made, because a Clean splices the new
  // variant into the host's state (useMediaPreviewActions' onCleanComplete)
  // after the server set was read. Returns null for a non-image preview or a
  // lone variant.
  //
  // `preview` is substituted for its own entry in the host list first, which
  // is what the list scan needs while the lookup is in flight or after it
  // failed: a host that hydrates the OPEN item only (`useHydratedPreviewRoute`)
  // learns `cleanedFrom` for the preview and not for the row it came from, and
  // the scan reads `cleanedFrom` off the LIST.
  const fetchedVariants = useImageVariants(preview);
  const variantCandidates = useMemo(() => {
    let list = Array.isArray(items) ? items : [];
    if (preview) {
      const index = list.findIndex((i) => i?.key === preview.key);
      if (index !== -1 && list[index] !== preview) {
        list = list.slice();
        list[index] = preview;
      }
    }
    // A union with an empty set is the list itself — the short-circuit is an
    // optimization, not a read of `[]` as "not fetched".
    if (!fetchedVariants?.length) return list;
    const hostByFilename = new Map(list
      .filter((item) => item?.kind === 'image' && item.filename)
      .map((item) => [item.filename, item]));
    // The fetched record wins on LINEAGE — that is the whole point, since the
    // host's own row is exactly what may not carry `cleanedFrom`. But the
    // host's `key` wins outright wherever it lists the same file: picking a
    // variant writes that key to the URL, and prev/next nav (usePreviewNavigation)
    // and the annotation lookup both match on it, so a key that drifted from
    // the list would silently disable both (same contract useHydratedPreviewRoute
    // keeps when it merges a record over a host item).
    const byFilename = new Map(fetchedVariants.map((variant) => {
      const hosted = hostByFilename.get(variant.filename);
      return [variant.filename, hosted ? { ...variant, key: hosted.key } : variant];
    }));
    for (const [filename, item] of hostByFilename) {
      if (!byFilename.has(filename)) byFilename.set(filename, item);
    }
    return [...byFilename.values()];
  }, [fetchedVariants, items, preview]);
  const variantGroup = useMemo(
    () => computeImageVariantGroup(preview, variantCandidates),
    [preview, variantCandidates]
  );
  const onSelectVariant = useCallback((nextItem) => {
    if (!nextItem) return;
    setPreview(nextItem);
  }, [setPreview]);
  // Explicit Lightbox Save already shows its own inline error, so it stays silent.
  // Automatic analysis writes are guarded on the server, not by a second patch.
  const savePrompt = useCallback(async (item, prompt, { silent = true } = {}) => {
    const result = item.kind === 'image'
      ? await updateImagePrompt(item.filename, prompt, { silent })
      : await updateVideoPrompt(item.id, prompt, { silent });
    const nextPrompt = result?.prompt || '(no prompt)';
    setPromptOverride({ key: item.key, prompt: nextPrompt });
    onPromptSaved?.(item, nextPrompt);
    return result;
  }, [onPromptSaved]);
  const handlePromptAnalysis = useCallback(result => {
    const saved = savedAnalysisPrompt(result);
    if (!saved) return;
    if (preview?.key === saved.item.key) setPromptOverride({ key: saved.item.key, prompt: saved.prompt });
    onPromptSaved?.(saved.item, saved.prompt);
  }, [preview?.key, onPromptSaved]);
  // Delete and Hide run the host's own handlers, which drop the item from
  // `items` when it leaves the list (deleted, or hidden on a page that lists
  // visible items only) and keep it otherwise (pending on a peer, failed, or
  // still listed). Once the host's list no longer holds it, open the item that
  // took its place (or the one before it, or close) instead of leaving it open.
  const [removedKey, setRemovedKey] = useState(null);
  const thenAdvance = useCallback((handler) => handler && (async (item, ...args) => {
    // An item opened from a link is known only through the list it is about to leave.
    setPreview(item);
    await handler(item, ...args);
    setRemovedKey(item.key);
  }), [setPreview]);
  useEffect(() => {
    if (!removedKey) return;
    setRemovedKey(null);
    if (preview?.key === removedKey && !listed) leave();
  }, [removedKey, preview, listed, leave]);
  const deleteFromPreview = useMemo(() => thenAdvance(onDelete), [thenAdvance, onDelete]);
  const hideFromPreview = useMemo(() => thenAdvance(onToggleHidden), [thenAdvance, onToggleHidden]);
  const annotationKey = mediaAnnotationKey(preview);
  return (
    <MediaLightbox
      item={displayedPreview}
      onClose={() => setPreview(null)}
      annotation={annotationKey ? annotations?.[annotationKey] ?? null : null}
      onAnnotationChange={annotationKey && updateAnnotation ? (patch) => updateAnnotation(annotationKey, patch) : undefined}
      // A viewer item with no gallery record (an upload-only reference) has no
      // prompt to save.
      onPromptChange={mediaRecordRef(displayedPreview) ? savePrompt : undefined}
      onPosterChange={savePoster}
      onTrimClip={onTrimmed ? trimClip : undefined}
      onDelete={deleteFromPreview || undefined}
      onToggleHidden={hideFromPreview || undefined}
      variantGroup={variantGroup}
      onSelectVariant={onSelectVariant}
      onPromptAnalysis={handlePromptAnalysis}
      quickEditReferenceChoices={items}
      {...handlers}
      {...navProps}
    />
  );
}
