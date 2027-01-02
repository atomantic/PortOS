/**
 * Live server-backed status for local Depth Anything runs on a catalog ingredient,
 * kept in sync over `catalog:local-depth` and reconciled on mount, reconnect, and visibility.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getCatalogLocalDepthStatus } from '../services/apiCatalog';
import useMounted from './useMounted';
import { useSocketEvent } from './useSocketEvent';

const EMPTY_RUNS = new Map();
const MAX_PENDING_EPOCHS = 4;
const MAX_PENDING_KEYS_PER_EPOCH = 32;

const hasEpoch = (value) => typeof value?.serverEpoch === 'string' && value.serverEpoch.length > 0;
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

function bufferPendingEpochEvent(pendingByEpoch, epoch, payload, seq) {
  let entry = pendingByEpoch.get(epoch);
  if (!entry) {
    if (pendingByEpoch.size >= MAX_PENDING_EPOCHS) {
      const oldestEpoch = pendingByEpoch.keys().next().value;
      pendingByEpoch.delete(oldestEpoch);
    }
    entry = { lastSeq: seq, runs: new Map() };
    pendingByEpoch.set(epoch, entry);
  } else {
    entry.lastSeq = seq;
  }

  const existing = entry.runs.get(payload.mediaKey);
  if (existing && shouldRejectIncoming(existing.run, payload)) {
    return;
  }
  if (!existing && entry.runs.size >= MAX_PENDING_KEYS_PER_EPOCH) {
    const oldestKey = entry.runs.keys().next().value;
    entry.runs.delete(oldestKey);
  }
  entry.runs.set(payload.mediaKey, {
    run: payload,
    completedRun: payload.status === 'completed' ? payload : (existing?.completedRun ?? null),
  });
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
  const currentIngredientId = active ? ingredientId : null;
  const [runsByMediaKey, setRunsByMediaKey] = useState(EMPTY_RUNS);
  const runsRef = useRef(runsByMediaKey);
  runsRef.current = runsByMediaKey;

  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const viewRef = useRef({
    active,
    ingredientId: currentIngredientId,
    generation: 1,
  });
  if (viewRef.current.active !== active || viewRef.current.ingredientId !== currentIngredientId) {
    viewRef.current = {
      active,
      ingredientId: currentIngredientId,
      generation: viewRef.current.generation + 1,
    };
  }
  const viewGeneration = viewRef.current.generation;
  const mountedRef = useMounted();

  const requestSeqRef = useRef(0);
  const reconcileGenRef = useRef(0);
  const lastSnapshotRevisionRef = useRef(null);
  const mutationVersionRef = useRef(0);
  const keyMutationVersionRef = useRef(new Map());
  const activeEpochRef = useRef(null);
  const pendingEpochEventsRef = useRef(new Map());
  const mismatchSeqRef = useRef(0);
  const inFlightReconcileRef = useRef(false);
  const reconcileFollowupNeededRef = useRef(false);
  const abortRef = useRef(null);

  const reconcile = useCallback(async () => {
    if (!mountedRef.current || !viewRef.current.active || viewRef.current.generation !== viewGeneration) return;
    const generation = viewRef.current.generation;
    const targetIngredientId = viewRef.current.ingredientId;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const reqVersion = mutationVersionRef.current;
    const startMismatchSeq = mismatchSeqRef.current;
    inFlightReconcileRef.current = true;
    const data = await getCatalogLocalDepthStatus(targetIngredientId, { silent: true, signal: controller.signal }).catch(() => null);
    if (
      controller.signal.aborted
      || !mountedRef.current
      || !viewRef.current.active
      || viewRef.current.generation !== generation
      || seq !== requestSeqRef.current
    ) return;
    inFlightReconcileRef.current = false;
    if (!Array.isArray(data?.runs)) {
      reconcileFollowupNeededRef.current = false;
      return;
    }

    const snapshotEpoch = hasEpoch(data) ? data.serverEpoch : (data.runs.find(hasEpoch)?.serverEpoch ?? null);
    const snapshotRevision = hasRevision(data) ? data.revision : null;
    const prevEpoch = activeEpochRef.current;
    // Server epochs are unordered UUIDs; only an authoritative fresh HTTP snapshot may transition epochs.
    const epochChanged = Boolean(snapshotEpoch && prevEpoch !== null && snapshotEpoch !== prevEpoch);
    if (snapshotEpoch) {
      activeEpochRef.current = snapshotEpoch;
    }
    reconcileGenRef.current += 1;

    const pendingForEpoch = snapshotEpoch ? pendingEpochEventsRef.current.get(snapshotEpoch) : null;
    if (snapshotEpoch) {
      pendingEpochEventsRef.current.delete(snapshotEpoch);
    }
    for (const [epochKey, entry] of pendingEpochEventsRef.current.entries()) {
      if (entry.lastSeq <= startMismatchSeq) {
        pendingEpochEventsRef.current.delete(epochKey);
      }
    }

    const snapshot = indexRunsByMediaKey(data.runs);
    if (epochChanged) {
      lastSnapshotRevisionRef.current = snapshotRevision;
      mutationVersionRef.current += 1;
      const nextKeyVersions = new Map();
      const merged = new Map(snapshot);
      const completedByKey = new Map();

      if (pendingForEpoch) {
        for (const [mediaKey, pendingEntry] of pendingForEpoch.runs.entries()) {
          const snapshotRun = merged.get(mediaKey);
          const pendingRun = pendingEntry.run;
          const acceptPending = snapshotRun
            ? !shouldRejectIncoming(snapshotRun, pendingRun)
            : (snapshotRevision === null || !hasRevision(pendingRun) || pendingRun.revision > snapshotRevision);
          if (acceptPending) {
            merged.set(mediaKey, pendingRun);
            nextKeyVersions.set(mediaKey, mutationVersionRef.current);
          }
          if (pendingEntry.completedRun && (acceptPending || merged.has(mediaKey))) {
            completedByKey.set(mediaKey, pendingEntry.completedRun);
          }
        }
      }

      for (const [mediaKey, run] of merged.entries()) {
        if (run.status === 'completed') {
          completedByKey.set(mediaKey, run);
        }
      }

      keyMutationVersionRef.current = nextKeyVersions;
      const next = merged.size === 0 ? EMPTY_RUNS : merged;
      runsRef.current = next;
      setRunsByMediaKey(next);
      for (const run of completedByKey.values()) {
        onCompletedRef.current?.(run);
      }
      if (reconcileFollowupNeededRef.current) {
        reconcileFollowupNeededRef.current = false;
        if (pendingEpochEventsRef.current.size > 0) {
          void reconcile();
        }
      }
      return;
    }

    if (snapshotRevision !== null) {
      lastSnapshotRevisionRef.current = lastSnapshotRevisionRef.current === null
        ? snapshotRevision
        : Math.max(lastSnapshotRevisionRef.current, snapshotRevision);
    }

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
    if (reconcileFollowupNeededRef.current) {
      reconcileFollowupNeededRef.current = false;
      if (pendingEpochEventsRef.current.size > 0 || mismatchSeqRef.current > startMismatchSeq) {
        void reconcile();
      }
    }
  }, [viewGeneration]);

  const scheduleEpochReconcile = useCallback(() => {
    if (inFlightReconcileRef.current) {
      reconcileFollowupNeededRef.current = true;
      return;
    }
    void reconcile();
  }, [reconcile]);

  useEffect(() => {
    if (!active) {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current += 1;
      reconcileGenRef.current += 1;
      lastSnapshotRevisionRef.current = null;
      mutationVersionRef.current += 1;
      keyMutationVersionRef.current = new Map();
      pendingEpochEventsRef.current = new Map();
      mismatchSeqRef.current += 1;
      inFlightReconcileRef.current = false;
      reconcileFollowupNeededRef.current = false;
      runsRef.current = EMPTY_RUNS;
      setRunsByMediaKey(EMPTY_RUNS);
      return;
    }
    reconcileGenRef.current += 1;
    lastSnapshotRevisionRef.current = null;
    mutationVersionRef.current += 1;
    keyMutationVersionRef.current = new Map();
    pendingEpochEventsRef.current = new Map();
    mismatchSeqRef.current += 1;
    inFlightReconcileRef.current = false;
    reconcileFollowupNeededRef.current = false;
    runsRef.current = EMPTY_RUNS;
    setRunsByMediaKey(EMPTY_RUNS);
    void reconcile();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current += 1;
      inFlightReconcileRef.current = false;
      reconcileFollowupNeededRef.current = false;
    };
  }, [active, currentIngredientId, reconcile]);

  const handleEvent = useCallback((payload) => {
    if (!mountedRef.current || !viewRef.current.active || viewRef.current.generation !== viewGeneration) return;
    if (!payload || payload.ingredientId !== viewRef.current.ingredientId || !payload.mediaKey) return;
    const incomingEpoch = hasEpoch(payload) ? payload.serverEpoch : null;
    if (incomingEpoch) {
      if (activeEpochRef.current === null) {
        activeEpochRef.current = incomingEpoch;
      } else if (incomingEpoch !== activeEpochRef.current) {
        // Conflicting epoch UUIDs are unordered: retain bounded latest events per epoch until
        // an authoritative snapshot verifies identity, and coalesce reconciliation if in flight.
        const mSeq = ++mismatchSeqRef.current;
        bufferPendingEpochEvent(pendingEpochEventsRef.current, incomingEpoch, payload, mSeq);
        scheduleEpochReconcile();
        return;
      }
    }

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
  }, [scheduleEpochReconcile, viewGeneration]);

  useSocketEvent('catalog:local-depth', handleEvent, { enabled: active, reconcile });

  const beginRequest = useCallback((mediaKey) => {
    if (!mountedRef.current || !viewRef.current.active || viewRef.current.generation !== viewGeneration || !mediaKey) return null;
    return {
      ingredientId: viewRef.current.ingredientId,
      mediaKey,
      generation: viewRef.current.generation,
      version: mutationVersionRef.current,
      epoch: activeEpochRef.current,
      reconcileGeneration: reconcileGenRef.current,
    };
  }, [viewGeneration]);

  const markRunning = useCallback((mediaKey, ack = null) => {
    if (!mountedRef.current || !viewRef.current.active || viewRef.current.generation !== viewGeneration || !mediaKey) return;
    const currentView = viewRef.current;
    const attempt = ack?.attempt;
    if (attempt) {
      if (attempt.generation !== currentView.generation) return;
      if (attempt.ingredientId && attempt.ingredientId !== currentView.ingredientId) return;
      if (attempt.mediaKey && attempt.mediaKey !== mediaKey) return;
    }

    const ackEpoch = hasEpoch(ack) ? ack.serverEpoch : null;
    const startedBeforeLatestReconcile = typeof attempt?.reconcileGeneration === 'number'
      && attempt.reconcileGeneration < reconcileGenRef.current;

    if (ackEpoch) {
      if (activeEpochRef.current === null) {
        activeEpochRef.current = ackEpoch;
      } else if (ackEpoch !== activeEpochRef.current) {
        // Conflicting epoch UUIDs are unordered: never retire the known epoch.
        // Fence attempts started before the latest authoritative reconciliation; otherwise reconcile.
        if (!startedBeforeLatestReconcile) {
          mismatchSeqRef.current += 1;
          scheduleEpochReconcile();
        }
        return;
      }
    } else if (attempt?.epoch && activeEpochRef.current && attempt.epoch !== activeEpochRef.current) {
      return;
    }

    if (startedBeforeLatestReconcile) {
      const provenNewerOnCurrentEpoch = Boolean(
        ackEpoch
        && ackEpoch === activeEpochRef.current
        && hasRevision(ack)
        && lastSnapshotRevisionRef.current !== null
        && ack.revision > lastSnapshotRevisionRef.current,
      );
      if (!provenNewerOnCurrentEpoch) return;
    }

    const candidate = {
      ingredientId: currentView.ingredientId,
      mediaKey,
      status: 'running',
      startedAt: typeof ack?.startedAt === 'number' ? ack.startedAt : Date.now(),
      ...(ackEpoch ? { serverEpoch: ackEpoch } : {}),
      ...(typeof ack?.runId === 'string' && ack.runId ? { runId: ack.runId } : {}),
      ...(hasRevision(ack) ? { revision: ack.revision } : {}),
    };

    const current = runsRef.current.get(mediaKey);
    if (shouldRejectIncoming(current, candidate)) return;
    if (!hasRevision(candidate) && typeof attempt?.version === 'number') {
      if ((keyMutationVersionRef.current.get(mediaKey) ?? 0) > attempt.version) return;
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
  }, [scheduleEpochReconcile, viewGeneration]);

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
