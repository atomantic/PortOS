/**
 * Shared series-scoped snapshot + background run lifecycle (initial load, status re-attach, SSE
 * progress with close reload, and start/cancel handlers).
 *
 * Use when: A series-keyed view owns a snapshot resource and a runnable background analysis
 * (Reader Panel, Editorial Roadmap).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from '../components/ui/Toast';
import { usePipelineProgress } from './usePipelineProgress';

const EMPTY_PAYLOAD = {};

/**
 * Owns the shared series snapshot and background run lifecycle:
 * initial snapshot read + active-run status re-attach, race guards on series switches,
 * error-preserving reloads, SSE progress subscription with reload on stream close,
 * and start/cancel handlers.
 *
 * @param {string|null|undefined} seriesId
 * @param {object} config
 * @param {(id: string, opts: { silent: boolean }) => Promise<any>} config.fetchSnapshot
 * @param {(id: string, opts: { silent: boolean }) => Promise<{ active?: boolean }>} config.fetchStatus
 * @param {(id: string, payload: object, opts: { silent: boolean }) => Promise<any>} config.startRun
 * @param {(id: string) => Promise<any>} config.cancelRun
 * @param {(id: string) => string} config.sseUrlBuilder
 * @param {object} [config.startPayload]
 * @param {string} [config.startErrorMessage]
 */
export function useSeriesSnapshotRun(seriesId, {
  fetchSnapshot,
  fetchStatus,
  startRun,
  cancelRun,
  sseUrlBuilder,
  startPayload = EMPTY_PAYLOAD,
  startErrorMessage = 'Failed to start run',
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  // A failed read is kept apart from a successful empty snapshot (`null`), so callers
  // can distinguish load errors from an empty state.
  const [loadError, setLoadError] = useState(null);
  // Scoped to the series the run belongs to so a series switch drops `running` in the
  // same render and the SSE subscription never follows the new id under a prior run.
  const [runSeriesId, setRunSeriesId] = useState(null);
  const [starting, setStarting] = useState(false);
  const running = Boolean(seriesId) && runSeriesId === seriesId;
  const seriesIdRef = useRef(seriesId);

  // Keeps the last loaded snapshot on screen when a follow-up reload fails.
  const reload = useCallback(() => {
    if (!seriesId) return Promise.resolve();
    return fetchSnapshot(seriesId, { silent: true })
      .then((snapshot) => {
        if (seriesIdRef.current !== seriesId) return;
        setData(snapshot);
        setLoadError(null);
      })
      .catch((err) => {
        if (seriesIdRef.current === seriesId) setLoadError(err ?? new Error('Request failed'));
      });
  }, [seriesId, fetchSnapshot]);

  // Initial load + re-attach to an active run from a prior visit so its completion still
  // refreshes this view. The `canceled` guard prevents a slow response for a previous
  // seriesId from overwriting the current one.
  useEffect(() => {
    seriesIdRef.current = seriesId;
    setData(null);
    setLoadError(null);
    if (!seriesId) { setLoading(false); return undefined; }
    let canceled = false;
    setLoading(true);
    fetchSnapshot(seriesId, { silent: true })
      .then((snapshot) => { if (!canceled) setData(snapshot); })
      .catch((err) => { if (!canceled) setLoadError(err ?? new Error('Request failed')); })
      .finally(() => { if (!canceled) setLoading(false); });
    fetchStatus(seriesId, { silent: true })
      .then((s) => { if (!canceled && s?.active) setRunSeriesId(seriesId); })
      .catch(() => {});
    return () => { canceled = true; };
  }, [seriesId, fetchSnapshot, fetchStatus]);

  // Reload when the run ends. `closed` covers a terminal frame or a dropped/404 stream.
  const { latest, closed } = usePipelineProgress(sseUrlBuilder, [seriesId], { enabled: running });
  useEffect(() => {
    if (closed && running) {
      setRunSeriesId(null);
      reload();
    }
  }, [closed, running, reload]);

  const start = useCallback(() => {
    if (!seriesId) return;
    setStarting(true);
    startRun(seriesId, startPayload, { silent: true })
      .then(() => setRunSeriesId(seriesId))
      .catch((err) => toast.error(err?.message || startErrorMessage))
      .finally(() => setStarting(false));
  }, [seriesId, startRun, startPayload, startErrorMessage]);

  const cancel = useCallback(() => {
    if (seriesId) cancelRun(seriesId).catch(() => {});
    setRunSeriesId(null);
    reload();
  }, [seriesId, cancelRun, reload]);

  return { data, loading, loadError, runSeriesId, starting, running, latest, reload, start, cancel };
}
