/**
 * Live server-backed status for local Depth Anything runs on a catalog ingredient,
 * kept in sync over `catalog:local-depth` and reconciled on mount, reconnect, and visibility.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getCatalogLocalDepthStatus } from '../services/apiCatalog';
import { useSocketEvent } from './useSocketEvent';

const EMPTY_RUNS = new Map();

const hasRevision = (run) => typeof run?.revision === 'number' && Number.isFinite(run.revision);

function shouldRejectIncoming(current, incoming) {
  if (!current) return false;
  if (hasRevision(current) && hasRevision(incoming)) {
    if (incoming.revision < current.revision) return true;
    if (incoming.revision === current.revision && current.status !== 'running' && incoming.status === 'running') {
      return true;
    }
    return false;
  }
  if (current.runId && incoming.runId && current.runId === incoming.runId) {
    if (current.status !== 'running' && incoming.status === 'running') return true;
  }
  return false;
}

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
  const mutationVersionRef = useRef(0);
  const keyMutationVersionRef = useRef(new Map());
  const abortRef = useRef(null);

  const reconcile = useCallback(async () => {
    if (!active) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const reqVersion = mutationVersionRef.current;
    const data = await getCatalogLocalDepthStatus(ingredientId, { silent: true, signal: controller.signal }).catch(() => null);
    if (controller.signal.aborted || seq !== requestSeqRef.current) return;
    if (!Array.isArray(data?.runs)) return;

    const snapshot = indexRunsByMediaKey(data.runs);
    const snapshotRevision = hasRevision(data) ? data.revision : null;
    const prev = runsRef.current;
    const merged = new Map();
    const newlyCompleted = [];
    const allKeys = new Set([...prev.keys(), ...snapshot.keys()]);

    for (const mediaKey of allKeys) {
      const current = prev.get(mediaKey);
      const incoming = snapshot.get(mediaKey);
      const keyMutatedDuringRequest = (keyMutationVersionRef.current.get(mediaKey) ?? 0) > reqVersion;

      if (incoming) {
        if (current && shouldRejectIncoming(current, incoming)) {
          merged.set(mediaKey, current);
          continue;
        }
        if (current && (!hasRevision(current) || !hasRevision(incoming)) && keyMutatedDuringRequest) {
          merged.set(mediaKey, current);
          continue;
        }
        merged.set(mediaKey, incoming);
        if (incoming.status === 'completed' && current?.status === 'running') {
          newlyCompleted.push(incoming);
        }
      } else if (current) {
        if (snapshotRevision !== null && hasRevision(current) && snapshotRevision < current.revision) {
          merged.set(mediaKey, current);
        } else if (keyMutatedDuringRequest) {
          merged.set(mediaKey, current);
        }
      }
    }

    const next = merged.size === 0 ? EMPTY_RUNS : merged;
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
      mutationVersionRef.current += 1;
      keyMutationVersionRef.current = new Map();
      runsRef.current = EMPTY_RUNS;
      setRunsByMediaKey(EMPTY_RUNS);
      return;
    }
    mutationVersionRef.current += 1;
    keyMutationVersionRef.current = new Map();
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
    const current = runsRef.current.get(payload.mediaKey);
    if (shouldRejectIncoming(current, payload)) return;
    if (current && hasRevision(current) && hasRevision(payload) && payload.revision === current.revision && current.status === payload.status) {
      return;
    }
    mutationVersionRef.current += 1;
    keyMutationVersionRef.current.set(payload.mediaKey, mutationVersionRef.current);
    const next = new Map(runsRef.current);
    next.set(payload.mediaKey, payload);
    runsRef.current = next;
    setRunsByMediaKey(next);
    if (payload.status === 'completed') {
      onCompletedRef.current?.(payload);
    }
  }, [ingredientId]);

  useSocketEvent('catalog:local-depth', handleEvent, { enabled: active, reconcile });

  const beginRequest = useCallback((mediaKey) => {
    if (!active || !mediaKey) return null;
    return { ingredientId, mediaKey, version: mutationVersionRef.current };
  }, [active, ingredientId]);

  const markRunning = useCallback((mediaKey, ack = null) => {
    if (!active || !mediaKey) return;
    if (ack?.attempt?.ingredientId && ack.attempt.ingredientId !== ingredientId) return;
    const current = runsRef.current.get(mediaKey);
    const candidate = {
      ingredientId,
      mediaKey,
      status: 'running',
      startedAt: typeof ack?.startedAt === 'number' ? ack.startedAt : Date.now(),
      ...(typeof ack?.runId === 'string' && ack.runId ? { runId: ack.runId } : {}),
      ...(hasRevision(ack) ? { revision: ack.revision } : {}),
    };
    if (shouldRejectIncoming(current, candidate)) return;
    if (!hasRevision(candidate) && typeof ack?.attempt?.version === 'number') {
      if ((keyMutationVersionRef.current.get(mediaKey) ?? 0) > ack.attempt.version) return;
    }
    if (current && current.status === 'running' && hasRevision(current) && hasRevision(candidate) && current.revision === candidate.revision) {
      return;
    }
    mutationVersionRef.current += 1;
    keyMutationVersionRef.current.set(mediaKey, mutationVersionRef.current);
    const next = new Map(runsRef.current);
    next.set(mediaKey, candidate);
    runsRef.current = next;
    setRunsByMediaKey(next);
  }, [active, ingredientId]);

  const getRun = useCallback((mediaKey) => (mediaKey ? runsByMediaKey.get(mediaKey) || null : null), [runsByMediaKey]);
  const isRunning = useCallback((mediaKey) => Boolean(mediaKey && runsByMediaKey.get(mediaKey)?.status === 'running'), [runsByMediaKey]);

  return {
    runsByMediaKey,
    getRun,
    isRunning,
    beginRequest,
    markRunning,
    reconcile,
  };
}
