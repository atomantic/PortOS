/**
 * Live server-backed status for local Depth Anything runs on a catalog ingredient,
 * kept in sync over `catalog:local-depth` and reconciled on mount, reconnect, and visibility.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getCatalogLocalDepthStatus } from '../services/apiCatalog';
import { useSocketEvent } from './useSocketEvent';

const EMPTY_RUNS = new Map();

function indexRunsByMediaKey(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return EMPTY_RUNS;
  const next = new Map();
  // Server returns active runs before recent terminal outcomes; keep the first entry per mediaKey.
  for (const run of runs) {
    if (!run?.mediaKey || next.has(run.mediaKey)) continue;
    next.set(run.mediaKey, run);
  }
  return next.size === 0 ? EMPTY_RUNS : next;
}

export function useLocalDepthStatus(ingredientId, { enabled = true, onCompleted } = {}) {
  const active = Boolean(enabled && ingredientId);
  const [runsByMediaKey, setRunsByMediaKey] = useState(EMPTY_RUNS);
  const runsRef = useRef(runsByMediaKey);
  runsRef.current = runsByMediaKey;

  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const requestSeqRef = useRef(0);
  const abortRef = useRef(null);

  const reconcile = useCallback(async () => {
    if (!active) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const data = await getCatalogLocalDepthStatus(ingredientId, { silent: true, signal: controller.signal }).catch(() => null);
    if (controller.signal.aborted || seq !== requestSeqRef.current) return;
    if (!Array.isArray(data?.runs)) return;

    const next = indexRunsByMediaKey(data.runs);
    const prev = runsRef.current;
    const newlyCompleted = [];
    for (const [mediaKey, run] of next.entries()) {
      if (run.status === 'completed' && prev.get(mediaKey)?.status === 'running') {
        newlyCompleted.push(run);
      }
    }
    runsRef.current = next;
    setRunsByMediaKey(next);
    for (const run of newlyCompleted) {
      onCompletedRef.current?.(run);
    }
  }, [active, ingredientId]);

  useEffect(() => {
    if (!active) {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current += 1;
      runsRef.current = EMPTY_RUNS;
      setRunsByMediaKey(EMPTY_RUNS);
      return;
    }
    runsRef.current = EMPTY_RUNS;
    setRunsByMediaKey(EMPTY_RUNS);
    void reconcile();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current += 1;
    };
  }, [active, ingredientId, reconcile]);

  const handleEvent = useCallback((payload) => {
    if (!payload || payload.ingredientId !== ingredientId || !payload.mediaKey) return;
    const next = new Map(runsRef.current);
    next.set(payload.mediaKey, payload);
    runsRef.current = next;
    setRunsByMediaKey(next);
    if (payload.status === 'completed') {
      onCompletedRef.current?.(payload);
    }
  }, [ingredientId]);

  useSocketEvent('catalog:local-depth', handleEvent, { enabled: active, reconcile });

  const markRunning = useCallback((mediaKey) => {
    if (!active || !mediaKey) return;
    const next = new Map(runsRef.current);
    next.set(mediaKey, {
      ingredientId,
      mediaKey,
      status: 'running',
      startedAt: Date.now(),
    });
    runsRef.current = next;
    setRunsByMediaKey(next);
  }, [active, ingredientId]);

  const getRun = useCallback((mediaKey) => (mediaKey ? runsByMediaKey.get(mediaKey) || null : null), [runsByMediaKey]);
  const isRunning = useCallback((mediaKey) => Boolean(mediaKey && runsByMediaKey.get(mediaKey)?.status === 'running'), [runsByMediaKey]);

  return {
    runsByMediaKey,
    getRun,
    isRunning,
    markRunning,
    reconcile,
  };
}
