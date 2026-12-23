import { useEffect, useRef, useState } from 'react';
import { Trash2, Loader2 } from '../icons';
import { getTimelineSources, eraseTimelineSource } from '../../services/apiTimeline.js';
import toast from '../ui/Toast';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import useMounted from '../../hooks/useMounted';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { formatCount, formatDateNumeric } from '../../lib/formatters';

// What a sync may still add after the delete, where the general sentence is not true.
const NEW_ACTIVITY = {
  spotify: 'This also disconnects Spotify.',
  // YouTube dates a watch only by its day.
  youtube: 'If youtube is still connected, watches from tomorrow on will be added.',
};

// Per-source counts with a typed-confirmation erase (#12987). Deleting is
// irreversible locally: background syncs skip what was erased (#25713), and only
// re-importing the same export restores it. `onChanged` lets the page refresh the day view.
export default function ManageImportedDataPanel({ reloadKey, onChanged }) {
  const [sources, setSources] = useState([]);
  const [visible, setVisible] = useState(false);
  const [target, setTarget] = useState(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [removing, setRemoving] = useState(null);
  const pending = useRef(false);
  const generation = useRef(0);
  const mounted = useMounted();
  // Syncs and imports from elsewhere change the per-source counts.
  const [liveKey, setLiveKey] = useState(0);
  const reloadCounts = () => setLiveKey((key) => key + 1);
  useSocketEvent('timeline:changed', reloadCounts, { reconcile: reloadCounts });

  useEffect(() => {
    if (pending.current) return;
    let active = true;
    const current = ++generation.current;
    getTimelineSources({ silent: true }).then((r) => {
      if (active && generation.current === current) {
        setSources(r?.sources || []);
        if (r?.sources?.length) setVisible(true);
        setError(null);
      }
    }).catch((err) => { if (active && generation.current === current) setError(err.message || 'Could not load imported data.'); });
    return () => { active = false; };
  }, [reloadKey, liveKey]);

  const cancel = () => { setTarget(null); setTyped(''); };

  const erase = async () => {
    const source = target;
    if (pending.current || !source || typed !== source) return;
    pending.current = true;
    generation.current++;
    setBusy(true);
    setError(null);
    let confirmedGone = false;
    const result = await eraseTimelineSource(source, { silent: true })
      .catch(async (err) => {
        if (!mounted.current) return null;
        setError(err.message || 'Could not delete imported data.');
        // A lost acknowledgement can follow a committed delete. Re-read once;
        // never repeat the mutation or turn an unavailable read into absence.
        const current = ++generation.current;
        const fresh = await getTimelineSources({ silent: true }).catch(() => null);
        if (!mounted.current || generation.current !== current || !Array.isArray(fresh?.sources)) return null;
        if (fresh.sources.some(row => row.source === source)) setSources(fresh.sources);
        else {
          confirmedGone = true;
          const next = [...fresh.sources];
          const index = sources.findIndex(row => row.source === source);
          if (index !== -1) next.splice(Math.min(index, next.length), 0, sources[index]);
          setSources(next);
          setRemoving(source);
          cancel();
        }
        return null;
      });
    // A reload requested during deletion must not publish pre-delete counts.
    // Keep its read lane closed through a successful row's collapse.
    generation.current++;
    pending.current = Boolean(result) || confirmedGone;
    if (!mounted.current) return;
    setBusy(false);
    if (!result) return;
    toast.success(`Deleted ${formatCount(result.deleted)} ${source} event(s)`);
    setRemoving(source);
    cancel();
  };

  const finishRemoval = (source) => {
    pending.current = false;
    const current = ++generation.current;
    setSources((list) => list.filter((row) => row.source !== source));
    setRemoving(null);
    // Reconcile counts after the mutation and animation; keep any lost-ack
    // warning visible even when this authoritative read succeeds.
    getTimelineSources({ silent: true }).then((fresh) => {
      if (mounted.current && generation.current === current && !pending.current && Array.isArray(fresh?.sources)) {
        setSources(fresh.sources);
      }
    }).catch((err) => {
      if (mounted.current && generation.current === current && !pending.current) setError(err.message || 'Could not load imported data.');
    });
    onChanged?.();
  };

  if (!visible && !error) return null;

  return (
    <div className="rounded border border-port-border bg-port-card p-3 text-xs">
      <div className="mb-2 font-medium text-gray-300">Manage imported data</div>
      {error && <p role="alert" className="mb-2 text-port-error">{error}</p>}
      <div role="list" tabIndex={-1}>
        {sources.length === 0 && <p className="text-gray-400">No imported events.</p>}
        {sources.map((s) => (
          <CollapsibleListItem key={s.source} removing={removing === s.source} onExited={() => finishRemoval(s.source)}>
            <div role="listitem">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-gray-200">{s.source}</span>
              <span className="text-gray-400">
                {formatCount(s.eventCount)} events
                {s.earliestAt && ` · ${formatDateNumeric(s.earliestAt)} – ${formatDateNumeric(s.latestAt)}`}
              </span>
              <button
                type="button"
                disabled={busy || !!removing}
                onClick={() => { setTarget(s.source); setTyped(''); setError(null); }}
                className="ml-auto inline-flex items-center gap-1 rounded border border-port-border px-2 py-1 text-port-error hover:border-port-error"
              >
                <Trash2 size={12} /> Delete
              </button>
            </div>
            {target === s.source && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label htmlFor={`erase-${s.source}`} className="text-gray-400">
                  Type <span className="font-mono text-gray-200">{s.source}</span> to delete all {formatCount(s.eventCount)} events
                </label>
                <input
                  id={`erase-${s.source}`}
                  disabled={busy}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  className="rounded border border-port-border bg-port-bg px-2 py-1 text-gray-200"
                />
                <button
                  type="button"
                  disabled={typed !== s.source || busy}
                  onClick={erase}
                  className="inline-flex items-center gap-1 rounded bg-port-error px-2 py-1 text-white disabled:opacity-40"
                >
                  {busy && <Loader2 size={12} className="animate-spin" />} Confirm delete
                </button>
                <button type="button" disabled={busy} onClick={cancel} className="px-2 py-1 text-gray-400 hover:text-gray-200">Cancel</button>
                <p className="w-full text-gray-400">
                  Sync will not bring these events back. {NEW_ACTIVITY[s.source] ?? `If ${s.source} is still connected, new activity will be added.`}
                </p>
              </div>
            )}
          </div>
          </CollapsibleListItem>
        ))}
      </div>
    </div>
  );
}
