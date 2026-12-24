/**
 * One group of same-named-but-different-id duplicate records (Universes or
 * Series in a universe). Renders each copy with its counts + an inline rename,
 * plus group-level "Merge…" and "Keep both" actions. Shared between Sharing →
 * Duplicates (DuplicatesTab) and the inline resolver on the Universes page.
 */

import { useEffect, useState } from 'react';
import { GitMerge, Pencil, Check, X, Copy } from '../icons';
import toast from '../ui/Toast';
import { updateUniverse } from '../../services/apiUniverseBuilder.js';
import { updatePipelineSeries } from '../../services/apiPipeline.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';

export default function DuplicateGroup({ kind, label, group, onMerge, onRenamed, onKeepBoth }) {
  return (
    <div className="border border-port-border rounded-lg p-4 bg-port-card">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="min-w-0 text-sm font-medium text-port-text [overflow-wrap:anywhere]">
          <Copy size={14} className="mr-2 inline text-port-warning" aria-hidden="true" />{label}: <span className="text-port-warning">{group.records[0].name}</span>
          {' '}<span className="text-xs text-port-text-muted">({group.records.length} copies)</span>
        </h3>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" onClick={() => onMerge(kind, group.records)}
            className="port-studio-btn port-studio-btn-primary gap-1.5">
            <GitMerge size={13} /> Merge…
          </button>
          <button type="button" onClick={onKeepBoth}
            className="px-2.5 py-1.5 rounded border border-port-border text-port-text-muted hover:text-port-text text-xs">
            Keep both
          </button>
        </div>
      </div>
      <div className="space-y-2">
        {group.records.map((r) => <RecordRow key={r.id} kind={kind} record={r} onRenamed={onRenamed} />)}
      </div>
    </div>
  );
}

function RecordRow({ kind, record, onRenamed }) {
  const [editing, setEditing] = useState(false);
  const renameRef = useSwapFocus(editing);
  const [name, setName] = useState(record.name);
  const [busy, setBusy] = useState(false);

  // Keep the editable name in sync with the prop after a rename + reload so
  // reopening the inline editor never shows the stale initial value. Only when
  // not actively editing, so we don't clobber the user's in-progress text.
  useEffect(() => {
    if (!editing) setName(record.name);
  }, [record.name, editing]);

  const save = async () => {
    if (!name.trim() || name === record.name) { setEditing(false); return; }
    setBusy(true);
    const update = kind === 'universe' ? updateUniverse : updatePipelineSeries;
    const ok = await update(record.id, { name: name.trim() }, { silent: true })
      .then(() => true).catch((err) => { toast.error(`Rename failed: ${err.message}`); return false; });
    setBusy(false);
    if (ok) { toast.success('Renamed'); setEditing(false); onRenamed(); }
  };

  const counts = record.counts;
  return (
    <div className="flex items-center justify-between gap-3 text-xs bg-port-bg border border-port-border rounded px-3 py-2">
      <div className="min-w-0 flex-1">
        {editing ? (
          <div className="flex items-center gap-3">
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)}
              aria-label={`Rename ${record.name}`}
              onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false); }}
              className="flex-1 px-2 py-1 bg-port-card border border-port-border rounded text-port-text" />
            <button type="button" onClick={save} disabled={busy} aria-label="Save" className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-success hover:opacity-80"><Check size={14} /></button>
            <button type="button" onClick={() => { setEditing(false); setName(record.name); }} aria-label="Cancel" className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted hover:text-port-text"><X size={14} /></button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-port-text truncate">{record.name}</span>
            <button ref={renameRef} type="button" onClick={() => setEditing(true)} aria-label="Rename" className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted hover:text-port-text" title="Rename"><Pencil size={12} /></button>
          </div>
        )}
        <div className="text-port-text-muted mt-0.5 font-mono truncate">{record.id}</div>
      </div>
      <div className="text-port-text-muted text-right whitespace-nowrap">
        {counts && <div>{counts.characters}c · {counts.places}p · {counts.objects}o · {counts.categories} cats</div>}
        {kind === 'universe' && <div>{record.linkedSeriesCount} series · {record.linkedCollectionItemCount} media</div>}
        {kind === 'series' && <div>{record.seasonCount} seasons{record.hasArc ? ' · arc' : ''}</div>}
        <div className="text-[10px]">updated {record.updatedAt?.slice(0, 10)}</div>
      </div>
    </div>
  );
}
