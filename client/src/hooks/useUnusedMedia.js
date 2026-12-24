/**
 * State for cleaning up unused media in Media History: the counts and sizes, the files picked for deletion
 * and a delete that runs in batches with progress.
 *
 * `selected` is a `Map` of media key to file size. `selectAll` reads every matching row, not only the loaded
 * ones, and leaves favorites and files rated good out.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { listMediaGalleryPage } from '../services/apiImageVideo.js';
import { deleteUnusedMedia, getUnusedMediaSummary } from '../services/apiMedia.js';
import { galleryRowKey } from './useGalleryPage';
import useMounted from './useMounted';

const DELETE_BATCH = 50;
const READ_PAGE = 200;

/**
 * @param {object} options
 * @param {object} options.filters - the gallery filters on screen; `filters.use` turns this on
 * @param {object} options.page - the `useGalleryPage` result showing them
 * @param {object} options.annotations - favorites and ratings by media key
 * @param {(outcome: { deleted: number, waiting: number, skipped: number, failed: number, stopped: boolean }) => void} options.onDeleted
 */
export default function useUnusedMedia({ filters, page, annotations, onDeleted }) {
  const { use, project } = filters;
  const active = Boolean(use);
  const { setItems, refresh, total } = page;
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(() => new Map());
  const [selecting, setSelecting] = useState(false);
  const [progress, setProgress] = useState(null); // { done, total } while deleting
  const stop = useRef(false);
  const mounted = useMounted();
  const scope = JSON.stringify(filters);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  // Another filter shows other files, so nothing stays picked out of sight.
  useEffect(() => { setSelected(new Map()); }, [scope]);

  // The list total moves when a render finishes or a file goes, so the counts are read again with it.
  useEffect(() => {
    if (!active) { setSummary(null); return undefined; }
    let current = true;
    getUnusedMediaSummary({ project }, { silent: true })
      .then((next) => { if (current) { setSummary(next); setError(null); } })
      .catch((err) => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [active, project, total]);

  const toggle = useCallback((item) => setSelected((previous) => {
    const next = new Map(previous);
    if (!next.delete(item.key)) next.set(item.key, item.fileSizeBytes ?? 0);
    return next;
  }), []);

  const selectAll = async () => {
    setSelecting(true);
    setError(null);
    const keep = (key) => annotations[key]?.starred || annotations[key]?.rating === 'good';
    try {
      const found = new Map();
      for (let offset = 0, more = true; more;) {
        const next = await listMediaGalleryPage({ ...filters, summary: undefined, limit: READ_PAGE, offset }, { silent: true });
        if (!mounted.current || scopeRef.current !== scope) return;
        for (const row of next.items) if (!keep(galleryRowKey(row))) found.set(galleryRowKey(row), row.data.fileSizeBytes ?? 0);
        offset += next.items.length;
        more = next.items.length > 0 && offset < next.total;
      }
      setSelected(found);
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      if (mounted.current) setSelecting(false);
    }
  };

  const deleteSelected = async () => {
    const keys = [...selected.keys()];
    const outcome = { deleted: 0, waiting: 0, skipped: 0, failed: 0, stopped: false };
    stop.current = false;
    setError(null);
    setProgress({ done: 0, total: keys.length });
    try {
      for (let at = 0; at < keys.length; at += DELETE_BATCH) {
        if (stop.current) { outcome.stopped = true; break; }
        const batch = keys.slice(at, at + DELETE_BATCH);
        const { items, skipped } = await deleteUnusedMedia(batch, { silent: true });
        const gone = new Set(items.filter((item) => item.gone).map((item) => item.key));
        outcome.deleted += gone.size;
        outcome.skipped += skipped.length;
        outcome.failed += items.filter((item) => item.status === 'failed').length;
        outcome.waiting += items.filter((item) => !item.gone && item.status !== 'failed').length;
        if (!mounted.current) return;
        setItems((rows) => rows.filter((row) => !gone.has(galleryRowKey(row))));
        setSelected((previous) => new Map([...previous].filter(([key]) => !batch.includes(key))));
        setProgress({ done: Math.min(at + DELETE_BATCH, keys.length), total: keys.length });
      }
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      if (mounted.current) {
        setProgress(null);
        refresh();
        onDeleted(outcome);
      }
    }
  };

  return { active, summary, error, selected, selecting, progress, toggle, selectAll,
    clear: () => setSelected(new Map()), deleteSelected, stopDeleting: () => { stop.current = true; } };
}
