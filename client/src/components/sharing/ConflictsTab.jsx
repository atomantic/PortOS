/**
 * Sharing → Conflicts. Lists versions the non-blocking conflict journal
 * preserved when a cross-install LWW merge would have silently overwritten a
 * locally-diverged edit. Entries are grouped per record. The user can restore
 * their whole version, merge back specific fields, or discard (keep what synced
 * in), one entry at a time or every entry of a record at once.
 */

import { useEffect, useState, useCallback } from 'react';
import { Loader2, GitMerge, RotateCcw, Trash2, ChevronDown, ChevronRight } from '../icons';
import toast from '../ui/Toast';
import InlineDiff from '../ui/InlineDiff';
import { listConflicts, getConflict, resolveConflict, deleteConflict } from '../../services/apiSyncReview.js';
import LoadFailedState from '../ui/LoadFailedState';
import { formatDateTime } from '../../lib/formatters';

// The list arrives newest first, so groups and the rows inside them keep that order.
const groupByRecord = (conflicts) => {
  const groups = new Map();
  for (const c of conflicts) {
    const key = `${c.recordKind}:${c.recordId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return [...groups];
};

const counted = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// Sentences for what a restore did beyond the listed fields (the resolve response's `restoreEffects`).
const effectNotices = ({ storyboardSyncStopped, makingOfLeftOut } = {}) => {
  const notices = [];
  if (storyboardSyncStopped) notices.push('Storyboard sync is off for this video, so the board does not overwrite the restored shots.');
  if (makingOfLeftOut) {
    const parts = [['posts', 'unposted thread'], ['items', 'saved item']]
      .filter(([key]) => makingOfLeftOut[key] > 0)
      .map(([key, noun]) => counted(makingOfLeftOut[key], noun));
    notices.push(`The making-of story is full: ${parts.join(' and ')} from your version did not fit beside the posted threads.`);
  }
  return notices;
};

const asText = (v) => {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
};

export default function ConflictsTab() {
  const [loading, setLoading] = useState(true);
  const [conflicts, setConflicts] = useState(null);
  // #7260 — when the server reports the sync base-hash store as unreadable,
  // detection is running fail-closed (every overwrite journals) but nothing
  // persists. Show it so an empty list can't read as "no conflicts".
  const [degraded, setDegraded] = useState(null);
  const [refusal, setRefusal] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    const result = await listConflicts('pending', { silent: true, hostControlOptional: true })
      .then((res) => ({ res: Array.isArray(res?.conflicts) ? res : null }))
      .catch((err) => ({ res: null, refusal: err?.code === 'HOST_CONTROL_FORBIDDEN' ? err.message : null }));
    setRefusal(result.refusal ?? null);
    setConflicts(result.res?.conflicts ?? null);
    setDegraded(result.res?.conflictDetection?.degraded ? result.res.conflictDetection : null);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  // Resolved/removed rows leave local state; re-downloading the list is unnecessary.
  // A restore can bring a deleted record back, so `restored` unflags its other rows.
  const removeEntry = useCallback((id, restored) => setConflicts((cs) => cs?.filter((c) => c.id !== id)
    .map((c) => (restored && c.recordKind === restored.recordKind && c.recordId === restored.recordId
      ? { ...c, recordMissing: false }
      : c)) ?? cs), []);

  // Held here so a row's in-flight state and failure survive its group shrinking.
  const [busyIds, setBusyIds] = useState(() => new Set());
  const [discardErrors, setDiscardErrors] = useState({});

  // Starting any action on a row drops its earlier discard failure.
  const setBusy = useCallback((ids, busy) => {
    if (busy) setDiscardErrors((errors) => Object.fromEntries(Object.entries(errors).filter(([id]) => !ids.includes(id))));
    setBusyIds((s) => {
      const next = new Set(s);
      for (const id of ids) {
        if (busy) next.add(id); else next.delete(id);
      }
      return next;
    });
  }, []);

  const discardAll = async (entries) => {
    const ids = entries.map((c) => c.id);
    setBusy(ids, true);
    let failed = 0;
    for (const id of ids) {
      await resolveConflict(id, { action: 'discard' }, { silent: true })
        .then(() => removeEntry(id))
        .catch((err) => {
          failed += 1;
          setDiscardErrors((errors) => ({ ...errors, [id]: err.message || 'Request failed' }));
        });
      setBusy([id], false);
    }
    if (failed) toast.error(`Could not discard ${failed} of ${ids.length} entries.`);
    else toast.success(`Discarded ${ids.length} entries — kept the synced version.`);
  };

  if (loading) {
    return <div role="status" className="flex items-center gap-2 text-gray-400 text-sm py-8"><Loader2 className="animate-spin" size={16} /> Loading conflicts…</div>;
  }

  return (
    <div className="space-y-4">
      {conflicts === null && <LoadFailedState title="Could not load pending conflicts." hint={refusal ?? 'Retry to try again.'} onRetry={load} />}
      {degraded && (
        <div role="alert" className="bg-port-warning/10 border border-port-warning/40 rounded-lg px-3 py-2 text-sm text-port-warning">
          ⚠️ Conflict detection is degraded — {degraded.reason || 'the sync base-hash store is unreadable'}. Overwrites are still archived here fail-closed.
        </div>
      )}
      <p className="text-sm text-gray-400">
        When two machines edited the same record, sync keeps the newest by timestamp — but the overwritten version is
        archived here so nothing is lost. Restore yours, merge back specific fields, or discard.
      </p>
      {conflicts?.length === 0 ? (
        <div className="text-sm text-gray-500 py-8 text-center border border-port-border rounded-lg">✓ No pending conflicts.</div>
      ) : (
        groupByRecord(conflicts ?? []).map(([key, entries]) => (
          <RecordGroup key={key} entries={entries} busy={entries.some((c) => busyIds.has(c.id))} onDiscardAll={discardAll}>
            {entries.map((c) => (
              <ConflictEntry key={c.id} entry={c} onResolved={removeEntry} busy={busyIds.has(c.id)}
                onBusyChange={setBusy} discardError={discardErrors[c.id]} showMissing={entries.length === 1} />
            ))}
          </RecordGroup>
        ))
      )}
    </div>
  );
}

const recordLabel = (entry) => (
  <>
    {entry.recordKind} <span className="font-mono text-[11px] text-gray-500">{entry.recordId?.slice(0, 14)}</span>
  </>
);

function MissingRecordBadge() {
  return <span className="text-[11px] text-port-warning border border-port-warning/40 rounded px-1.5">Record deleted</span>;
}

// A record with one entry renders as a bare row; the wrapper stays so rows keep
// their state when a group shrinks to one.
function RecordGroup({ entries, busy, onDiscardAll, children }) {
  const grouped = entries.length > 1;
  const first = entries[0];
  return (
    <div role={grouped ? 'group' : undefined} aria-label={grouped ? `${first.recordKind} ${first.recordId}` : undefined}
      className={grouped ? 'border border-port-border rounded-lg p-2 space-y-2' : undefined}>
      {grouped && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex flex-wrap items-center gap-2 text-sm text-white min-w-0">
            <span>{recordLabel(first)}</span>
            <span className="text-[11px] text-gray-500">{entries.length} conflicts, newest first</span>
            {first.recordMissing && <MissingRecordBadge />}
          </div>
          <button type="button" onClick={() => onDiscardAll(entries)} disabled={busy}
            className="min-h-[44px] pointer-fine:sm:min-h-0 px-2 py-1 rounded border border-port-border text-gray-400 hover:text-white text-[11px]">
            Discard all for this record
          </button>
        </div>
      )}
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function ConflictEntry({ entry, onResolved, busy, onBusyChange, discardError, showMissing }) {
  const [expanded, setExpanded] = useState(false);
  const [selectedFields, setSelectedFields] = useState(() => new Set());
  const setBusy = (value) => onBusyChange([entry.id], value);
  // Full entry (diff values) loads the first time the row expands; the list is a compact projection.
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const fields = (entry.diffSummary || []).map((d) => d.field);

  const loadDetail = async () => {
    setDetailLoading(true);
    setDetailError(null);
    await getConflict(entry.id, { silent: true })
      .then(setDetail)
      .catch((err) => setDetailError(err.message || 'Failed to load'));
    setDetailLoading(false);
  };

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !detail && !detailLoading) loadDetail();
  };

  const resolve = async (action, fieldList) => {
    setBusy(true);
    const result = await resolveConflict(entry.id, { action, ...(fieldList ? { fields: fieldList } : {}) }, { silent: true })
      .then((res) => ({ res })).catch((err) => { toast.error(`Resolve failed: ${err.message}`); return null; });
    setBusy(false);
    if (result) {
      const msg = action === 'discard' ? 'Discarded — kept the synced version.'
        : action === 'merge-fields' ? 'Merged selected fields.'
          : 'Restored your version.';
      const notices = effectNotices(result.res?.restoreEffects);
      // A longer confirmation stays up long enough to read.
      toast.success([msg, ...notices].join(' '), notices.length ? { duration: 10000 } : undefined);
      onResolved(entry.id, action === 'discard' ? undefined : entry);
    }
  };

  const remove = async () => {
    setBusy(true);
    const ok = await deleteConflict(entry.id, { silent: true }).then(() => true)
      .catch((err) => { toast.error(`Delete failed: ${err.message}`); return false; });
    setBusy(false);
    if (ok) onResolved(entry.id);
  };

  const toggleField = (f) => setSelectedFields((s) => {
    const next = new Set(s);
    if (next.has(f)) next.delete(f); else next.add(f);
    return next;
  });

  return (
    <div className="border border-port-border rounded-lg bg-port-card">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 p-3">
        <button type="button" onClick={toggleExpanded} aria-expanded={expanded} aria-controls={expanded ? `conflict-detail-${entry.id}` : undefined} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0 basis-full sm:flex-1 min-h-[44px] pointer-fine:sm:min-h-0 text-left">
          {expanded ? <ChevronDown size={14} aria-hidden="true" className="text-gray-500 shrink-0" /> : <ChevronRight size={14} aria-hidden="true" className="text-gray-500 shrink-0" />}
          <span className="text-sm text-white truncate">{recordLabel(entry)}</span>
          {showMissing && entry.recordMissing && <MissingRecordBadge />}
          <span className="text-[11px] text-gray-500 min-w-0">
            {fields.length} field(s) · via {entry.source?.via || 'sync'}{entry.source?.peerId ? ` (${entry.source.peerId.slice(0, 8)})` : ''} · {formatDateTime(entry.detectedAt, '')}
          </span>
        </button>
        <div className="flex items-center gap-1.5 shrink-0">
          <button type="button" onClick={() => resolve('restore-all')} disabled={busy}
            className="port-btn port-btn-primary gap-1 min-h-[44px] pointer-fine:sm:min-h-0 text-[11px]" title="Restore your overwritten version">
            <RotateCcw size={12} /> Restore mine
          </button>
          <button type="button" onClick={() => resolve('discard')} disabled={busy}
            className="min-h-[44px] pointer-fine:sm:min-h-0 px-2 py-1 rounded border border-port-border text-gray-400 hover:text-white text-[11px]">
            Discard
          </button>
          <button type="button" onClick={remove} disabled={busy} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error" title="Remove entry" aria-label="Remove entry">
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {discardError && (
        <div role="alert" className="border-t border-port-border px-3 py-2 text-xs text-port-error">
          Discard failed: {discardError}
        </div>
      )}

      {expanded && (
        <div id={`conflict-detail-${entry.id}`} className="border-t border-port-border p-3 space-y-3">
          {detailLoading && <div role="status" className="flex items-center gap-2 text-gray-400 text-xs"><Loader2 className="animate-spin" size={14} /> Loading diff…</div>}
          {detailError && (
            <div role="alert" className="text-xs text-port-error flex items-center gap-2">
              Could not load the diff: {detailError}
              <button type="button" onClick={loadDetail} className="underline">Retry</button>
            </div>
          )}
          {(detail?.diffSummary || []).map((d) => (
            <div key={d.field} className="border border-port-border rounded p-2">
              <label className="flex flex-wrap items-center gap-2 text-xs text-white mb-1.5">
                <input type="checkbox" checked={selectedFields.has(d.field)} onChange={() => toggleField(d.field)} />
                {d.field} <span className="text-[10px] text-gray-500">({d.changed})</span>
                {d.alsoRestores && <span className="text-[10px] text-gray-400">also restores {d.alsoRestores.join(' and ')}</span>}
              </label>
              {/* old = your archived local value, new = the version that synced in.
                  A deep-diffable field (object map / array of canon entries) carries
                  `parts` — one focused diff per changed sub-entry, labelled by its
                  key/name — instead of one giant JSON blob. */}
              {Array.isArray(d.parts) ? (
                <div className="space-y-2">
                  {d.parts.map((p) => (
                    <div key={p.path} className="pl-2 border-l-2 border-port-border">
                      <div className="font-mono text-[10px] text-gray-400 mb-1">
                        {p.label ?? p.path} <span className="text-gray-600">({p.changed})</span>
                      </div>
                      <InlineDiff oldText={asText(p.localValue)} newText={asText(p.remoteValue)} />
                    </div>
                  ))}
                </div>
              ) : (
                <InlineDiff oldText={asText(d.localValue)} newText={asText(d.remoteValue)} />
              )}
            </div>
          ))}
          <div className="flex justify-end">
            <button type="button" disabled={busy || selectedFields.size === 0}
              onClick={() => resolve('merge-fields', [...selectedFields])}
              className="port-studio-btn port-studio-btn-primary gap-1.5">
              <GitMerge size={13} /> Merge {selectedFields.size || ''} selected field{selectedFields.size === 1 ? '' : 's'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
