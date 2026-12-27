/**
 * The card and lightbox actions of a media library page (Media History, Gallery, a collection) over
 * its `useGalleryPage({ media: true })` window.
 *
 * Covers preview handoffs, hide, upscale, make vertical, delete, prompt and poster edits, and derived
 * copies (clean, watermark removal, film look, upscale) spliced into the grid without a reload.
 *
 * Use when: A page renders `MediaLibraryGrid` plus `MediaPreview` over gallery rows.
 */

import { useCallback, useRef, useState } from 'react';
import { useLocation, useNavigate } from '../lib/router/index.js';
import toast from '../components/ui/Toast';
import { makeVideoVertical } from '../services/apiImageVideo.js';
import { galleryRowKey } from './useGalleryPage';
import { useMediaDelete } from './useMediaDelete';
import { useMediaHideToggle } from './useMediaHideToggle';
import useMediaPreviewActions from './useMediaPreviewActions';
import { savedAnalysisPrompt } from '../components/media/mediaDetail.js';

/**
 * @param {object} options
 * @param {object} options.page - the `useGalleryPage` result whose rows the grid shows
 * @param {object[]} options.items - the normalized rows on screen
 * @param {boolean} [options.listsHidden] - `false`: the page lists unhidden media only, `true`: hidden media only, undefined: both
 * @param {boolean} [options.notifyOnDelete] - toast a plain success after a delete
 * @param {boolean} [options.prependDerived=true] - a new copy matches the page's filters and joins the top
 * @param {(row: object) => void} [options.onDerived] - page bookkeeping for a new copy (collection membership)
 * @param {(item: object, pendingDelete: object|null) => void} [options.onPending] - extra pending-delete bookkeeping
 * @param {(item: object) => void} [options.onRemoved] - extra bookkeeping for a deleted item
 */
export default function useMediaLibraryActions({ page, items, listsHidden, notifyOnDelete = false, prependDerived = true, onDerived, onPending, onRemoved }) {
  const navigate = useNavigate();
  const { items: rows, setItems: setRows, setTotal, refresh } = page;
  const updateRow = useCallback((item, update) => setRows(current => current.map(row => galleryRowKey(row) === item.key
    ? { ...row, data: update(row.data) } : row)), [setRows]);

  const removeRow = useCallback((item) => {
    // A peer-hosted stub is not a gallery row and never counted toward the total.
    if (rows.some(row => galleryRowKey(row) === item.key)) setTotal(total => total === null ? null : Math.max(0, total - 1));
    setRows(current => current.filter(row => galleryRowKey(row) !== item.key));
    refresh();
  }, [rows, setRows, setTotal, refresh]);

  const addDerived = useCallback(async (kind, data) => {
    const row = { kind, data };
    await onDerived?.(row);
    if (prependDerived) setRows(current => [row, ...current.filter(other => galleryRowKey(other) !== galleryRowKey(row))]);
    refresh();
  }, [onDerived, prependDerived, setRows, refresh]);

  const { deleteItem, cancelPendingDelete, pendingPeerNames } = useMediaDelete({
    rows: items,
    notifyOnDelete,
    onPending: useCallback((item, pendingDelete) => {
      onPending?.(item, pendingDelete);
      updateRow(item, ({ pendingDelete: _previous, ...data }) => pendingDelete ? { ...data, pendingDelete } : data);
    }, [onPending, updateRow]),
    onRemoved: useCallback((item) => {
      onRemoved?.(item);
      removeRow(item);
    }, [onRemoved, removeRow]),
  });

  const toggleHidden = useMediaHideToggle(useCallback((item, hidden) => {
    if (listsHidden === undefined) updateRow(item, data => ({ ...data, hidden }));
    else if (hidden !== listsHidden) removeRow(item);
    // An undone change brings back a row that this list had dropped.
    else refresh();
  }, [listsHidden, removeRow, updateRow, refresh]));

  const preview = useMediaPreviewActions({ onCleanComplete: useCallback(variant => addDerived('image', variant), [addDerived]) });

  // The card button opens a method-picker drawer (#6510) instead of upscaling
  // directly — the drawer owns the plan fetch, disclosure, and submit.
  const [upscaleItem, setUpscaleItem] = useState(null);
  const onUpscaled = useCallback(video => addDerived('video', video), [addDerived]);
  // The export is a media job; the new row appears in history when it finishes.
  const makeVertical = useCallback(async (item, ratio) => {
    try {
      const { job } = await makeVideoVertical(item.id, ratio, { silent: true });
      toast(job.deduplicated ? 'That vertical copy is already queued' : `Vertical ${ratio} copy queued — it lands in history when it finishes`);
    } catch (err) {
      toast.error(err.message || 'Vertical export failed');
    }
  }, []);
  // A ref, so a new search does not re-render every card.
  const { pathname, search } = useLocation();
  const pageRef = useRef();
  pageRef.current = `${pathname}${search}`;
  const annotate = useCallback(item => navigate(`/media/annotate/${encodeURIComponent(item.key)}?returnTo=${encodeURIComponent(pageRef.current)}`), [navigate]);
  const savePrompt = useCallback((item, prompt) => {
    updateRow(item, data => ({ ...data, prompt: prompt === '(no prompt)' ? '' : prompt }));
    refresh();
  }, [updateRow, refresh]);
  const [analysisItem, setAnalysisItem] = useState(null);
  const handleAnalysis = useCallback(result => {
    const saved = savedAnalysisPrompt(result);
    if (saved) savePrompt(saved.item, saved.prompt);
  }, [savePrompt]);
  const savePoster = useCallback((item, result) => updateRow(item, data => ({ ...data, thumbnail: result.thumbnail, posterSec: result.posterSec })), [updateRow]);

  const shared = {
    onRemix: preview.handleRemix,
    onSendToImage: preview.handleSendToImage,
    onSendToVideo: preview.handleSendToVideo,
    onSendTo3d: preview.handleSendTo3d,
    onContinue: preview.handleContinue,
    onDelete: deleteItem,
    onToggleHidden: toggleHidden,
  };
  return {
    cardActions: { ...shared, onUpscale: setUpscaleItem, onMakeVertical: makeVertical, onAnnotate: annotate, onAnalyzePrompt: setAnalysisItem, onCancelPendingDelete: cancelPendingDelete },
    previewActions: {
      ...shared,
      onClean: item => preview.handleClean(item?.raw || item),
      onRemoveWatermark: item => preview.handleRemoveWatermark(item?.raw || item),
      onFilmLookComplete: preview.handleFilmLookComplete,
      onPromptSaved: savePrompt,
      onPosterSaved: savePoster,
    },
    promptAnalysisModal: { item: analysisItem, open: Boolean(analysisItem), onClose: () => setAnalysisItem(null), onResult: handleAnalysis },
    upscaleDrawer: { item: upscaleItem, onClose: () => setUpscaleItem(null), onUpscaled },
    pendingPeerNames,
    updateRow,
  };
}
