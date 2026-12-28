import { useState } from 'react';
import {Archive,
  Pencil,
  Plus,
  Trash2,
  GitCompare,
  Calendar,
  FileText,
  Target,
  BookOpen,
  Dna,
  CheckCircle,
  ChevronDown,
  ChevronUp,
  X} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import {
  listTimeCapsuleSnapshots,
  createTimeCapsuleSnapshot,
  updateTimeCapsuleSnapshot,
  deleteTimeCapsuleSnapshot,
  getTimeCapsuleSnapshot,
  compareTimeCapsuleSnapshots,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import FormField from '../../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import ListLoadError from '../../ui/ListLoadError';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useListResource from '../../../hooks/useListResource';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import useDraftExit from '../../../hooks/useDraftExit.js';
import CapsuleContents from '../CapsuleContents';
import { formatBytes, formatDateTime, plural, timeAgo } from '../../../lib/formatters';
import { traitRows } from '../../../../../server/lib/digitalTwin/identityPortraitMarkdown.js';

// Silent: a failed read renders <ListLoadError>, so a toast would double up.
const fetchSnapshots = () => listTimeCapsuleSnapshots({ silent: true });

const FIELD = 'w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text placeholder-port-text-muted focus:outline-hidden focus:border-port-accent';

// The server's limit (`createSnapshotInputSchema`).
const NOTES_MAX = 1000;

function SnapshotEditor({ snapshot, labelRef, onSave, onCancel }) {
  const [label, setLabel] = useState(snapshot.label);
  const [description, setDescription] = useState(snapshot.description || '');
  const [saving, setSaving] = useState(false);
  const changed = label !== snapshot.label || description !== (snapshot.description || '');
  const draft = useDraftExit(changed && !saving);
  const submit = async (event) => {
    event.preventDefault();
    if (saving || !label.trim() || isTextOverLimit(description.trim(), NOTES_MAX)) return;
    setSaving(true);
    if (!await onSave({ label: label.trim(), description: description.trim() })) setSaving(false);
  };
  return (
    <form onSubmit={submit} aria-label={`Edit snapshot ${snapshot.label}`} className="p-3 sm:p-4 space-y-3">
      <FormField label="Snapshot label" labelClassName="block text-sm text-port-text-muted mb-1">
        <input ref={labelRef} type="text" maxLength={200} value={label} onChange={e => setLabel(e.target.value)} className={`${FIELD} min-h-[40px]`} />
      </FormField>
      <FormField label="Notes" labelClassName="block text-sm text-port-text-muted mb-1">
        <LimitedTextarea limit={NOTES_MAX} rows={3} value={description} onChange={e => setDescription(e.target.value)} className={`${FIELD} resize-y`} />
      </FormField>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={saving} className="port-btn port-btn-secondary min-h-[40px]">Cancel</button>
        <button type="submit" disabled={saving || !label.trim() || isTextOverLimit(description.trim(), NOTES_MAX)} className="port-btn port-btn-primary min-h-[40px]">{saving ? 'Saving...' : 'Save'}</button>
      </div>
      <UnsavedChangesConfirm guard={draft.exit} question="Discard the changes to this snapshot?" label="Discard the snapshot changes" onDiscard={draft.discard} variant="box" />
    </form>
  );
}

export default function TimeCapsuleTab({ onRefresh: _onRefresh }) {
  const { items: snapshots, state, error, retry, setItems: setSnapshots } = useListResource(fetchSnapshots);
  const loading = state === 'loading';
  const [creating, setCreating] = useState(false);

  // Create form
  const [showForm, setShowForm] = useState(false);
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');

  const draft = useDraftExit(showForm && !creating && (label.trim() !== '' || description.trim() !== ''));

  // Detail view
  const [viewingSnapshot, setViewingSnapshot] = useState(null);
  const [viewLoading, setViewLoading] = useState(false);

  // Compare
  const [compareMode, setCompareMode] = useState(false);
  const [compareIds, setCompareIds] = useState([]);
  const [compareResult, setCompareResult] = useState(null);
  const [comparing, setComparing] = useState(false);

  // Label and notes
  const [editingId, setEditingId] = useState(null);
  const [lastEditedId, setLastEditedId] = useState(null);
  const editRef = useSwapFocus(editingId);

  // Delete confirmation
  const [confirmDelete, setConfirmDelete] = useState(null);

  // A create changes the list too: the first of two equally near targets gets focus.
  const newButtonRef = useSwapFocus(showForm);
  const listRef = useSwapFocus(snapshots.length);
  const compareModeRef = useSwapFocus(compareMode);
  const compareButtonRef = useSwapFocus(!!compareResult);

  const handleCreate = async () => {
    if (!label.trim() || creating) return;
    setCreating(true);
    const snapshot = await createTimeCapsuleSnapshot(label.trim(), description.trim()).catch(() => null);
    setCreating(false);
    if (!snapshot) return;
    setSnapshots(prev => [snapshot, ...prev]);
    setLabel('');
    setDescription('');
    setShowForm(false);
    toast.success(`Snapshot "${snapshot.label}" created`);
  };

  const handleUpdate = async (id, details) => {
    const saved = await updateTimeCapsuleSnapshot(id, details).catch(() => null);
    if (!saved) return false;
    setSnapshots(prev => prev.map(s => (s.id === id ? { ...s, ...saved } : s)));
    setViewingSnapshot(current => (current?.id === id ? { ...current, ...saved } : current));
    setEditingId(null);
    toast.success(`Snapshot "${saved.label}" saved`);
    return true;
  };

  const handleDelete = async (id) => {
    const snap = snapshots.find(s => s.id === id);
    const ok = await deleteTimeCapsuleSnapshot(id).then(() => true).catch(() => false);
    if (!ok) return;
    setSnapshots(prev => prev.filter(s => s.id !== id));
    setConfirmDelete(null);
    if (viewingSnapshot?.id === id) setViewingSnapshot(null);
    toast.success(`Snapshot "${snap?.label}" deleted`);
  };

  const handleView = async (id) => {
    if (viewingSnapshot?.id === id) {
      setViewingSnapshot(null);
      return;
    }
    setViewLoading(true);
    const data = await getTimeCapsuleSnapshot(id).catch(() => null);
    setViewLoading(false);
    if (data) setViewingSnapshot(data);
  };

  const toggleCompareId = (id) => {
    setCompareIds(prev => {
      if (prev.includes(id)) return prev.filter(i => i !== id);
      if (prev.length >= 2) return [prev[1], id];
      return [...prev, id];
    });
    setCompareResult(null);
  };

  const handleCompare = async () => {
    if (compareIds.length !== 2) return;
    setComparing(true);
    const result = await compareTimeCapsuleSnapshots(compareIds[0], compareIds[1]).catch(() => null);
    setComparing(false);
    if (result) setCompareResult(result);
  };

  let compareStatus = '';
  if (compareResult && !comparing) {
    const count = compareResult.changes.length;
    compareStatus = count === 0 ? 'No differences' : `${plural(count, 'difference')} between the snapshots`;
  }

  const viewingTraits = traitRows(viewingSnapshot?.summary?.traits);

  if (loading) {
    return <StackedCardsSkeleton label="Loading time capsule" cards={3} />;
  }

  // A failed read must not read as "0 snapshots archived", and creating or
  // comparing against a list that never loaded would show a partial archive.
  if (state === 'error') {
    return <ListLoadError what="time capsule snapshots" error={error} onRetry={retry} />;
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <Archive size={20} />
            Time Capsule
          </h2>
          <p className="text-sm text-gray-500">
            {snapshots.length} snapshot{snapshots.length !== 1 ? 's' : ''} archived
          </p>
        </div>
        <div className="flex gap-2">
          {snapshots.length >= 2 && (
            <button
              ref={compareModeRef}
              onClick={() => {
                setCompareMode(!compareMode);
                setCompareIds([]);
                setCompareResult(null);
              }}
              aria-pressed={compareMode}
              disabled={editingId !== null}
              className={`flex items-center gap-2 px-3 py-2 min-h-[40px] rounded-lg border text-sm transition-colors disabled:opacity-50 ${
                compareMode
                  ? 'border-port-accent text-port-accent bg-port-accent/10'
                  : 'border-port-border text-gray-400 hover:text-white hover:border-gray-500'
              }`}
            >
              <GitCompare size={16} />
              Compare
            </button>
          )}
          <button
            ref={newButtonRef}
            onClick={() => setShowForm(!showForm)}
            aria-expanded={showForm}
            className="port-btn port-btn-primary flex gap-2 min-h-[40px]"
          >
            <Plus size={16} />
            New Snapshot
          </button>
        </div>
      </div>

      {/* Create Form */}
      {showForm && (
        <div className="bg-port-card rounded-lg border border-port-accent/30 p-4">
          <h3 className="font-medium text-white mb-3">Create Snapshot</h3>
          <div className="space-y-3">
            <FormField label="Snapshot label">
              <input
                type="text"
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder="Snapshot label (e.g., Spring 2026, Pre-career-change)"
                className="w-full px-3 py-2 min-h-[40px] bg-port-bg border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
                autoFocus
                onKeyDown={e => e.key === 'Enter' && !e.repeat && !creating && label.trim() && handleCreate()}
              />
            </FormField>
            <FormField label="Notes">
              <textarea
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder="Optional notes about this moment in time..."
                rows={2}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent resize-none"
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => { setShowForm(false); setLabel(''); setDescription(''); }}
                className="px-4 py-2 min-h-[40px] text-gray-400 hover:text-white text-sm"
              >
                Cancel
              </button>
              <button
                onClick={handleCreate}
                disabled={!label.trim() || creating}
                className="port-btn port-btn-primary flex gap-2 min-h-[40px]"
              >
                {creating ? <BrailleSpinner /> : <Archive size={14} />}
                {creating ? 'Creating...' : 'Create Snapshot'}
              </button>
            </div>
            <UnsavedChangesConfirm guard={draft.exit} question="Discard the snapshot you started?" label="Discard the new snapshot" onDiscard={draft.discard} variant="box" />
          </div>
        </div>
      )}

      {/* Compare Mode Banner */}
      {compareMode && (
        <div className="bg-port-card rounded-lg border border-port-accent/30 p-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <p className="text-sm text-gray-400">
            Select 2 snapshots to compare ({compareIds.length}/2 selected)
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => { setCompareMode(false); setCompareIds([]); setCompareResult(null); }}
              className="px-3 py-1.5 min-h-[36px] text-sm text-gray-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              ref={compareButtonRef}
              onClick={handleCompare}
              disabled={compareIds.length !== 2 || comparing}
              className="port-btn port-btn-primary flex gap-2 min-h-[36px]"
            >
              {comparing ? <BrailleSpinner /> : <GitCompare size={14} />}
              Compare
            </button>
          </div>
        </div>
      )}

      {/* Compare Result */}
      <p role="status" className="sr-only">{compareStatus}</p>
      {compareResult && (
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-medium text-white flex items-center gap-2">
              <GitCompare size={16} />
              Comparison: {compareResult.snapshot1.label} vs {compareResult.snapshot2.label}
            </h3>
            <button onClick={() => setCompareResult(null)} aria-label="Close" className="p-1 text-gray-400 hover:text-white min-h-[44px] min-w-[44px] flex items-center justify-center">
              <X size={16} />
            </button>
          </div>
          <div className="text-xs text-gray-500 mb-3">
            {formatDateTime(compareResult.snapshot1.createdAt)} &rarr; {formatDateTime(compareResult.snapshot2.createdAt)}
          </div>
          {compareResult.changes.length === 0 ? (
            <p className="text-sm text-gray-500">No differences found between these snapshots.</p>
          ) : (
            <div className="space-y-2">
              {compareResult.changes.map((change, i) => (
                <div key={i} className="flex flex-col sm:flex-row sm:items-start gap-x-3 p-2 bg-port-bg rounded-lg text-sm">
                  <span className="text-port-text-muted font-medium sm:w-48 shrink-0">{change.field}</span>
                  <span className="text-port-text min-w-0 break-words">
                    {change.value ? change.value.join(', ') : (
                      <>
                        <span className="text-port-error">{change.before ?? 'not set'}</span>
                        {' → '}
                        <span className="text-port-success">{change.after ?? 'not set'}</span>
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Empty State */}
      {snapshots.length === 0 && !showForm && (
        <div className="bg-port-card rounded-lg border border-port-border p-8 text-center">
          <Archive className="w-12 h-12 mx-auto mb-4 text-gray-600" />
          <h3 className="text-white font-medium mb-2">No snapshots yet</h3>
          <p className="text-sm text-gray-500 mb-4 max-w-md mx-auto">
            Create your first time capsule to preserve a snapshot of your digital twin.
            Track how your identity evolves over time.
          </p>
          <button
            ref={listRef}
            onClick={() => setShowForm(true)}
            className="port-btn port-btn-primary gap-2 min-h-[40px]"
          >
            <Plus size={16} />
            Create First Snapshot
          </button>
        </div>
      )}

      {/* Snapshot List */}
      {snapshots.length > 0 && (
        <div ref={listRef} role="group" aria-label="Snapshots" className="space-y-2">
          {snapshots.map(snap => {
            const isViewing = viewingSnapshot?.id === snap.id;
            const isCompareSelected = compareIds.includes(snap.id);

            return (
              <div key={snap.id}>
                <div className={`bg-port-card rounded-lg border transition-colors ${
                  isCompareSelected ? 'border-port-accent' : 'border-port-border'
                }`}>
                  {editingId === snap.id ? (
                    <SnapshotEditor
                      key="edit"
                      snapshot={snap}
                      labelRef={editRef}
                      onSave={(details) => handleUpdate(snap.id, details)}
                      onCancel={() => setEditingId(null)}
                    />
                  ) : (
                  <div key="row" className="flex items-center gap-3 p-3 sm:p-4">
                    {/* Compare checkbox */}
                    {compareMode && (
                      <input
                        type="checkbox"
                        checked={isCompareSelected}
                        onChange={() => toggleCompareId(snap.id)}
                        aria-label={`Compare ${snap.label}`}
                        className="w-5 h-5 shrink-0 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
                      />
                    )}

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-medium text-white truncate">{snap.label}</span>
                        <span className="text-xs text-gray-500 shrink-0">{timeAgo(snap.createdAt)}</span>
                      </div>
                      {snap.description && (
                        <p className="text-sm text-gray-500 truncate mb-1">{snap.description}</p>
                      )}
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
                        <span className="flex items-center gap-1">
                          <FileText size={12} />
                          {snap.summary?.documentCount ?? 0} docs
                        </span>
                        <span className="flex items-center gap-1">
                          <Target size={12} />
                          {snap.summary?.goalsCount ?? 0} goals
                        </span>
                        <span className="flex items-center gap-1">
                          <BookOpen size={12} />
                          {snap.summary?.storiesCount ?? 0} stories
                        </span>
                        {(snap.summary?.genomeMarkers ?? 0) > 0 && (
                          <span className="flex items-center gap-1">
                            <Dna size={12} />
                            {snap.summary.genomeMarkers} markers
                          </span>
                        )}
                        <span className="flex items-center gap-1">
                          <CheckCircle size={12} />
                          {snap.summary?.testHistoryCount ?? 0} tests
                        </span>
                        <span className="text-gray-600">{formatBytes(snap.sizeBytes)}</span>
                      </div>
                    </div>

                    {/* Actions */}
                    {!compareMode && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          aria-expanded={Boolean(isViewing)}
                          onClick={() => handleView(snap.id)}
                          className={`p-2 min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg transition-colors ${
                            isViewing ? 'text-port-accent bg-port-accent/10' : 'text-gray-400 hover:text-white hover:bg-port-border'
                          }`}
                          title={isViewing ? 'Close details' : 'View details'}
                          aria-label={`${isViewing ? 'Close' : 'View'} details of ${snap.label}`}
                        >
                          {viewLoading && viewingSnapshot === null ? (
                            <BrailleSpinner />
                          ) : isViewing ? (
                            <ChevronUp aria-hidden="true" size={16} />
                          ) : (
                            <ChevronDown aria-hidden="true" size={16} />
                          )}
                        </button>
                        <button
                          ref={snap.id === lastEditedId ? editRef : undefined}
                          type="button"
                          disabled={editingId !== null}
                          onClick={() => { setConfirmDelete(null); setEditingId(snap.id); setLastEditedId(snap.id); }}
                          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-port-text-muted hover:text-port-text rounded-lg hover:bg-port-border transition-colors disabled:opacity-50"
                          title="Edit label and notes" aria-label={`Edit label and notes of ${snap.label}`}
                        >
                          <Pencil size={16} />
                        </button>
                        {confirmDelete === snap.id ? (
                          <ConfirmButtonPair
                            prompt="Delete snapshot?"
                            confirmText="Delete"
                            ariaLabel="Confirm delete snapshot"
                            onConfirm={() => handleDelete(snap.id)}
                            onCancel={() => setConfirmDelete(null)}
                          />
                        ) : (
                          <button
                            onClick={() => setConfirmDelete(snap.id)}
                            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-400 hover:text-red-400 rounded-lg hover:bg-port-border transition-colors"
                            title="Delete snapshot" aria-label={`Delete snapshot ${snap.label}`}
                          >
                            <Trash2 size={16} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  )}
                </div>

                {/* Expanded Detail View */}
                {isViewing && viewingSnapshot && (
                  <div className="bg-port-bg border border-port-border border-t-0 rounded-b-lg p-4 -mt-1">
                    {viewingSnapshot.description && (
                      <div className="mb-4">
                        <h4 className="text-xs text-port-text-muted uppercase tracking-wider mb-2">Notes</h4>
                        <p className="text-sm text-port-text whitespace-pre-wrap wrap-anywhere">{viewingSnapshot.description}</p>
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
                      <div>
                        <h4 className="text-xs text-gray-500 uppercase tracking-wider mb-2">Metadata</h4>
                        <div className="space-y-1 text-sm">
                          <div><span className="text-gray-500">Created:</span> <span className="text-gray-300">{formatDateTime(viewingSnapshot.createdAt)}</span></div>
                          <div><span className="text-gray-500">Hash:</span> <span className="text-gray-300 font-mono text-xs">{viewingSnapshot.dataHash}</span></div>
                          <div><span className="text-gray-500">Size:</span> <span className="text-gray-300">{formatBytes(viewingSnapshot.sizeBytes)}</span></div>
                        </div>
                      </div>
                      <div>
                        <h4 className="text-xs text-gray-500 uppercase tracking-wider mb-2">Contents</h4>
                        <div className="space-y-1 text-sm">
                          <div><span className="text-gray-500">Documents:</span> <span className="text-gray-300">{viewingSnapshot.summary?.documentCount} ({viewingSnapshot.summary?.enabledDocuments} enabled)</span></div>
                          <div><span className="text-gray-500">Markdown files:</span> <span className="text-gray-300">{viewingSnapshot.summary?.markdownFiles}</span></div>
                          <div><span className="text-gray-500">Goals:</span> <span className="text-gray-300">{viewingSnapshot.summary?.goalsCount}</span></div>
                          <div><span className="text-gray-500">Stories:</span> <span className="text-gray-300">{viewingSnapshot.summary?.storiesCount}</span></div>
                          <div><span className="text-gray-500">Genome markers:</span> <span className="text-gray-300">{viewingSnapshot.summary?.genomeMarkers}</span></div>
                        </div>
                      </div>
                    </div>

                    {viewingSnapshot.data && <CapsuleContents snapshot={viewingSnapshot} />}

                    {/* Traits snapshot */}
                    {viewingTraits.length > 0 && (
                      <div className="mt-4">
                        <h4 className="text-xs text-port-text-muted uppercase tracking-wider mb-2">Personality Traits (at time of snapshot)</h4>
                        <div className="flex flex-wrap gap-2">
                          {viewingTraits.map(([name, value]) => (
                            <div key={name} className="bg-port-card border border-port-border rounded px-2 py-1 text-xs break-words min-w-0">
                              <span className="text-port-text-muted">{name}:</span>{' '}
                              <span className="text-port-text">{value}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Info Card */}
      <div className="bg-port-card rounded-lg border border-port-border p-4 text-sm text-gray-500">
        <div className="flex items-start gap-3">
          <Calendar size={16} className="mt-0.5 shrink-0 text-gray-600" />
          <div>
            <p className="text-gray-400 mb-1">Time capsules preserve a snapshot of your digital twin — documents, traits, goals, a count of your genome markers, autobiography stories, and test history.</p>
            <p>Create snapshots at meaningful moments to track how your identity evolves over time.</p>
          </div>
        </div>
      </div>
    </div>
  );
}
