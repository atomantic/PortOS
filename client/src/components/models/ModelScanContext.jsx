import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useSocketResource } from '../../hooks/useSocketResource';
import toast from '../ui/Toast';
import { getModelScans, runModelScan } from '../../services/apiModelScans.js';

/**
 * Security scans of Hugging Face models for every badge under one provider: one
 * list read, then `modelScan:updated` pushes applied in place (the payload is
 * the stored record, so a push needs no refetch).
 *
 * A scan an install, a model add or a download started in the background announces a
 * warning or danger verdict with a toast, because the person who pressed
 * Install is looking at the download banner, not the badge.
 */

const EVENTS = ['modelScan:updated'];
const ModelScanContext = createContext(null);

const byKey = (scans) => Object.fromEntries((scans || []).filter((s) => s?.key).map((s) => [s.key, s]));

function announce(scan) {
  if (!['install', 'add-model', 'download'].includes(scan?.trigger) || !['warn', 'danger'].includes(scan.verdict)) return;
  const counts = scan.counts || {};
  const what = scan.verdict === 'danger'
    ? `${counts.danger} dangerous finding${counts.danger === 1 ? '' : 's'}`
    : `${counts.warn} warning${counts.warn === 1 ? '' : 's'}`;
  const message = `Security scan of ${scan.repo}: ${what}. Open its scan badge to review.`;
  if (scan.verdict === 'danger') toast.error(message);
  else toast.warning(message);
}

export function ModelScanProvider({ children }) {
  const latest = useRef(null);
  const { data, updateData } = useSocketResource(async ({ reconcile, events }) => {
    if (!reconcile && events.length && latest.current) {
      const next = { ...latest.current };
      for (const { payload } of events) {
        if (!payload?.scan?.key) continue;
        next[payload.scan.key] = payload.scan;
        announce(payload.scan);
      }
      return next;
    }
    const res = await getModelScans({ silent: true });
    return byKey(res?.scans);
  }, { events: EVENTS });
  latest.current = data;

  const [pending, setPending] = useState(() => new Set());
  const scan = useCallback(async (key, request) => {
    setPending((prev) => new Set(prev).add(key));
    const res = await runModelScan(request).catch(() => null);
    if (res?.scan?.key) updateData((prev) => ({ ...(prev || {}), [res.scan.key]: res.scan }));
    setPending((prev) => { const next = new Set(prev); next.delete(key); return next; });
  }, [updateData]);

  const value = useMemo(() => ({ scans: data || {}, pending, scan }), [data, pending, scan]);
  return <ModelScanContext.Provider value={value}>{children}</ModelScanContext.Provider>;
}

/** The scan state for badges; null outside a provider, so a badge there renders nothing. */
export const useModelScans = () => useContext(ModelScanContext);
