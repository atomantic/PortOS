// Free up space: lists the reclaimable categories PortOS can clear, each behind its own confirm step,
// and explains the space only macOS or the user can release.

import { useEffect, useRef, useState } from 'react';
import { Eraser, RefreshCw, Trash2 } from '../icons';
import { Link } from '../../lib/router/index.js';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import { freeDiskReclaimCategory, scanDiskReclaim } from '../../services/apiSystem.js';
import { formatBytes, formatDateTime } from '../../lib/formatters.js';

const sizeText = (bytes) => (Number.isFinite(bytes) ? formatBytes(bytes) : 'Size unknown');
const confirmSizeSentence = (bytes) => (Number.isFinite(bytes) ? `About ${formatBytes(bytes)}.` : 'Size unknown.');

const formatUnavailableSource = (key) => {
  const text = String(key ?? '').replace(/[-_]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
};

function unavailableSourceLabels(catalog) {
  if (Array.isArray(catalog?.unavailableSources) && catalog.unavailableSources.length > 0) {
    return catalog.unavailableSources
      .map((source) => (typeof source === 'string' ? formatUnavailableSource(source) : source?.label || formatUnavailableSource(source?.id)))
      .filter(Boolean);
  }
  if (Array.isArray(catalog?.unavailable) && catalog.unavailable.length > 0) {
    return catalog.unavailable.map(formatUnavailableSource).filter(Boolean);
  }
  return [];
}

export function resultText(result) {
  if (result.status !== 'cleared') return `${result.label} was not cleared: ${result.reason || 'unknown reason'}`;
  const freed = Number.isFinite(result.freedBytes) ? ` Freed ${formatBytes(result.freedBytes)}.` : '';
  return `Cleared ${result.label}.${freed}${result.reason ? ` ${result.reason}` : ''}`;
}

function CategoryRow({ category, confirming, busy, locked, onRequest, onCancel, onConfirm }) {
  const size = sizeText(category.estimatedBytes);
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-lg bg-port-bg/50 p-3">
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="break-words text-sm font-medium text-port-text">{category.label}</span>
          <span className="text-sm tabular-nums text-port-text-muted">{size}</span>
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-port-text-muted">{category.reason}</p>
        {category.busy && <p className="mt-0.5 text-xs text-port-warning">{category.busyReason}</p>}
      </div>
      {category.busy ? (
        <span className="text-xs text-port-warning">In use</span>
      ) : confirming || busy ? (
        <ConfirmButtonPair
          prompt={`${category.consequence} ${confirmSizeSentence(category.estimatedBytes)}`}
          confirmText="Free"
          busyText="Freeing"
          busy={busy}
          confirmIcon={Trash2}
          ariaLabel={`Confirm freeing ${category.label}`}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      ) : (
        <button
          type="button"
          onClick={onRequest}
          disabled={locked}
          aria-label={`Free up ${category.label}`}
          className="port-btn port-btn-secondary min-h-[36px] pointer-coarse:min-h-11 gap-1.5 text-xs"
        >
          <Eraser size={13} aria-hidden="true" />
          Free up
        </button>
      )}
    </li>
  );
}

/**
 * `onChanged` runs after a category is cleared so the page can refresh its disk numbers.
 * `autoScan` scans on mount (the Storage tab); otherwise the list waits for the button.
 */
export default function FreeUpSpacePanel({ id = 'free-up-space', onChanged, autoScan = false, focusSignal = 0 }) {
  const [catalog, setCatalog] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [confirmingId, setConfirmingId] = useState(null);
  const [result, setResult] = useState(null);
  const sectionRef = useRef(null);
  const generationRef = useRef(0);

  const scan = async () => {
    const generation = ++generationRef.current;
    setScanning(true);
    setScanError(null);
    const outcome = await scanDiskReclaim({ silent: true }).then((value) => ({ value }), (error) => ({ error }));
    if (generation !== generationRef.current) return;
    setScanning(false);
    if (outcome.error) setScanError(outcome.error?.message || 'Could not scan for space to free');
    else setCatalog(outcome.value);
  };

  useEffect(() => {
    if (autoScan) scan();
    // Scan once on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!focusSignal) return;
    if (!catalog && !scanning) scan();
    sectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    sectionRef.current?.focus?.({ preventScroll: true });
    // React to each request to open the panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSignal]);

  const free = async (category) => {
    if (busyId) return;
    setBusyId(category.id);
    setResult(null);
    try {
      const outcome = await freeDiskReclaimCategory(category.id, { silent: true })
        .then((value) => ({ value }), (error) => ({ error }));
      if (outcome.error) {
        setResult({ status: 'failed', text: `${category.label} was not cleared: ${outcome.error?.message || 'request failed'}` });
        await scan();
      } else {
        const { result: cleared, catalog: nextCatalog } = outcome.value;
        try {
          if (cleared.status === 'cleared') await onChanged?.();
        } finally {
          generationRef.current += 1;
          setScanning(false);
          setCatalog(nextCatalog);
          setResult({ status: cleared.status, text: resultText(cleared) });
        }
      }
    } finally {
      setBusyId(null);
      setConfirmingId(null);
    }
  };

  const locked = Boolean(busyId) || scanning;
  const safe = catalog?.categories.filter((category) => category.group === 'safe') ?? [];
  const review = catalog?.categories.filter((category) => category.group === 'review') ?? [];
  const unavailableLabels = unavailableSourceLabels(catalog);

  return (
    <section
      id={id}
      ref={sectionRef}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      className="rounded-2xl border border-port-border bg-port-card p-4 outline-hidden sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={`${id}-title`} className="flex items-center gap-2 font-semibold text-port-text">
            <Eraser size={17} className="text-port-accent" aria-hidden="true" />
            Free up space
          </h3>
          <p className="mt-1 text-xs text-port-text-muted">
            Clear rebuildable caches and scratch files one category at a time. Each one asks you to confirm first.
            {catalog && ` Scanned ${formatDateTime(catalog.generatedAt)}.`}
          </p>
        </div>
        <button type="button" onClick={scan} disabled={locked} className="port-btn port-btn-secondary min-h-[40px] gap-2">
          <RefreshCw size={14} className={scanning ? 'animate-spin' : ''} aria-hidden="true" />
          {scanning ? 'Scanning…' : catalog ? 'Scan again' : 'Find space to free'}
        </button>
      </div>

      {result && (
        <p role="status" className={`mt-3 text-sm ${result.status === 'cleared' ? 'text-port-success' : 'text-port-warning'}`}>
          {result.text}
        </p>
      )}

      {scanError && !catalog && <ListLoadError what="space to free" error={{ message: scanError }} onRetry={scan} className="mt-4" />}
      {scanError && catalog && <p role="status" className="mt-3 text-sm text-port-warning">Refresh failed: {scanError}</p>}

      {catalog && (
        <div className="mt-4 space-y-5">
          {unavailableLabels.length > 0 && (
            <p role="status" className="text-sm text-port-warning">
              Some categories could not be read: {unavailableLabels.join(', ')}. Scan again to retry.
            </p>
          )}
          <div>
            <h4 className="text-sm font-medium text-port-text">
              Rebuildable caches and scratch files
              {catalog.safeBytes > 0 && <span className="ml-2 font-normal text-port-text-muted">about {formatBytes(catalog.safeBytes)}</span>}
            </h4>
            {safe.length === 0 ? (
              <p className="mt-2 text-sm text-port-text-muted">
                {unavailableLabels.length > 0 ? 'Nothing listed from the categories that could be read.' : 'No rebuildable caches or scratch files are large enough to clear.'}
              </p>
            ) : (
              <ul className="mt-2 space-y-2">
                {safe.map((category) => (
                  <CategoryRow
                    key={category.id}
                    category={category}
                    confirming={confirmingId === category.id}
                    busy={busyId === category.id}
                    locked={locked}
                    onRequest={() => setConfirmingId(category.id)}
                    onCancel={() => { if (!busyId) setConfirmingId(null); }}
                    onConfirm={() => free(category)}
                  />
                ))}
              </ul>
            )}
          </div>

          {review.length > 0 && (
            <div>
              <h4 className="text-sm font-medium text-port-text">Needs your decision</h4>
              <p className="mt-0.5 text-xs text-port-text-muted">Getting these back takes a large download or loses test data.</p>
              <ul className="mt-2 space-y-2">
                {review.map((category) => (
                  <CategoryRow
                    key={category.id}
                    category={category}
                    confirming={confirmingId === category.id}
                    busy={busyId === category.id}
                    locked={locked}
                    onRequest={() => setConfirmingId(category.id)}
                    onCancel={() => { if (!busyId) setConfirmingId(null); }}
                    onConfirm={() => free(category)}
                  />
                ))}
              </ul>
            </div>
          )}

          <div>
            <h4 className="text-sm font-medium text-port-text">Space PortOS cannot free from here</h4>
            <ul className="mt-2 space-y-2">
              {catalog.explanations.map((note) => (
                <li key={note.id} className="rounded-lg bg-port-bg/50 p-3">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-sm font-medium text-port-text">{note.label}</span>
                    {Number.isFinite(note.estimatedBytes) && (
                      <span className="text-sm tabular-nums text-port-text-muted">{formatBytes(note.estimatedBytes)}</span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs leading-relaxed text-port-text-muted">{note.explanation}</p>
                  <p className="mt-1 flex flex-wrap gap-x-4 text-xs">
                    {note.links.map((link) => (
                      <Link key={link.to} to={link.to} className="text-port-accent hover:underline">{link.label} →</Link>
                    ))}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
