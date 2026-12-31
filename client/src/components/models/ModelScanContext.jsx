import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useSocketResource } from '../../hooks/useSocketResource';
import toast from '../ui/Toast';
import { plural } from '../../lib/formatters.js';
import { getModelScans, runModelScan } from '../../services/apiLocalLlm.js';

/**
 * Security scans of Hugging Face models for every badge under one provider: one
 * list read, then `modelScan:updated` pushes applied in place (the payload is
 * the stored record, so a push needs no refetch).
 *
 * A scan an install, a model add or a download started in the background announces a
 * warning or danger verdict with a toast, because the person who pressed
 * Install is looking at the download banner, not the badge. A scan started from a
 * badge announces its start and its verdict in the provider's live region instead.
 */

const EVENTS = ['modelScan:updated'];
const ModelScanContext = createContext(null);

const byKey = (scans) => Object.fromEntries((scans || []).filter((s) => s?.key).map((s) => [s.key, s]));

/** The verdict in words. Like the badge, a partial or outdated scan is never called clean. */
function verdictText({ verdict, stale, counts = {} }) {
  const outdated = stale ? ', for another revision than the downloaded copy' : '';
  if (verdict === 'danger') return `${plural(counts.danger, 'dangerous finding')}${outdated}`;
  if (verdict === 'warn') return `${plural(counts.warn, 'warning')}${outdated}`;
  if (verdict === 'partial') return 'incomplete, part of the model was not read';
  if (verdict !== 'clean') return 'the scan failed';
  return `${counts.info ? `no warnings, ${plural(counts.info, 'note')}` : 'no findings'}${outdated}`;
}

const scanResult = (scan) => `Security scan of ${scan.repo}: ${verdictText(scan)}`;

function announce(scan) {
  if (!['install', 'add-model', 'download'].includes(scan?.trigger) || !['warn', 'danger'].includes(scan.verdict)) return;
  const message = `${scanResult(scan)}. Open its scan badge to review.`;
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
  // Set only here: the socket event of the same scan must not say its verdict twice.
  const [status, setStatus] = useState('');
  const scan = useCallback(async (key, repo, request) => {
    setPending((prev) => new Set(prev).add(key));
    setStatus(`Scanning ${repo}`);
    const res = await runModelScan(request).catch(() => null);
    if (res?.scan?.key) updateData((prev) => ({ ...(prev || {}), [res.scan.key]: res.scan }));
    setPending((prev) => { const next = new Set(prev); next.delete(key); return next; });
    // A failed request has its own error toast.
    setStatus(res?.scan ? scanResult(res.scan) : '');
  }, [updateData]);

  const value = useMemo(() => ({ scans: data || {}, pending, scan }), [data, pending, scan]);
  return (
    <ModelScanContext value={value}>
      <p role="status" className="sr-only">{status}</p>
      {children}
    </ModelScanContext>
  );
}

/** The scan state for badges; null outside a provider, so a badge there renders nothing. */
export const useModelScans = () => useContext(ModelScanContext);
