import { useEffect, useState, useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { GitBranch, Plus, RefreshCw, Trash2, CheckCircle, AlertCircle, Edit3, X } from '../icons';
import toast from '../ui/Toast';
import FormField from '../ui/FormField';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import {
  listReferenceRepos,
  addReferenceRepo,
  deleteReferenceRepo,
  checkReferenceRepo,
  markReferenceRepoReviewed,
  updateReferenceRepo,
} from '../../services/apiReferenceRepos.js';
import { getAppWorkTracker } from '../../services/apiApps.js';
import { formatDateTime, formatDurationMs } from '../../lib/formatters';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import useUnsavedEditors from '../../hooks/useUnsavedEditors';

// The reference form is dense, so its labels sit a step below FormField's
// default size rather than the config-page default.
const FIELD_LABEL_CLASS = 'block text-xs text-gray-500 mb-1';
const FIELD_INPUT_CLASS = 'w-full px-2 py-1 bg-port-bg border border-port-border rounded text-sm text-white focus:border-port-accent focus:outline-hidden';

// The newest commit a snapshot listed, the only safe "reviewed" pin. A saved
// snapshot from before batching has a truncated list and no `reviewHead`.
const reviewableHead = (snapshot) => snapshot?.reviewHead ?? (snapshot?.truncated ? null : snapshot?.head);

const newCountLabel = (snapshot) => (snapshot.truncated
  ? `${snapshot.commitCount} of ${snapshot.totalCommitCount}`
  : `${snapshot.commitCount}`);

/**
 * Where reference-watch records its proposals, keyed by the app's RESOLVED work
 * tracker. Mirrors the server-side {trackerInstructions} block so the UID note
 * doesn't lie when an app tracks issues in GitHub/GitLab/JIRA instead of
 * PLAN.md. Falls back to the PLAN.md wording when the tracker is unresolved.
 */
function refWatchDestination(tracker) {
  switch (tracker) {
    case 'github':
      return (<>proposals as GitHub issues (labeled <code>reference-watch</code>) for <code>/claim --issues</code> to pick up</>);
    case 'gitlab':
      return (<>proposals as GitLab issues (labeled <code>reference-watch</code>) for <code>/claim --issues</code> to pick up</>);
    case 'jira':
      return (<>proposals as JIRA tickets (labeled <code>reference-watch</code>) for the <code>claim-issue-jira</code> flow to pick up, or slug-tagged <code>[ref-watch-…]</code> items in <code>PLAN.md</code> for <code>/claim</code> / <code>plan-task</code> if JIRA credentials are unavailable</>);
    case 'plan':
      return (<>proposals as slug-tagged <code>[ref-watch-…]</code> checklist items in <code>PLAN.md</code> for <code>/claim</code> / <code>plan-task</code> to pick up</>);
    default:
      return (<>proposals in this app’s configured work tracker</>);
  }
}

/**
 * Per-app reference-repos manager. Embedded inside the app detail page's
 * "References" tab — the only surface for managing reference repos.
 */
export default function ReferenceReposPanel({ appId, appName }) {
  const [refs, setRefs] = useState([]);
  // Two distinct loading states:
  //   - `initialLoading` is true only on the very first fetch (mount); the
  //     panel renders a placeholder while it's true. Stays false after
  //     that, even on subsequent refreshes.
  //   - `refreshing` is true during post-mutation re-fetches. The panel
  //     keeps the list visible during refresh so per-row state (an
  //     unsaved edit draft, an expanded commit list <details>) doesn't
  //     get unmounted and lost every time the user clicks Check or
  //     Mark-reviewed.
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  // Per-ref UI state — keyed by ref id. Holds the in-progress check snapshot
  // (commit list) so the user can see what's queued before marking-as-reviewed.
  const [snapshots, setSnapshots] = useState({});
  // Track concurrent in-flight checks per-ref. Using a Set so two adjacent
  // rows can both spin without one row's completion clearing the other's
  // spinner. RefRow reads checking via `checkingIds.has(ref.id)`.
  const [checkingIds, setCheckingIds] = useState(() => new Set());
  const { guard, report } = useUnsavedEditors();
  // Resolved work tracker so the description tells the truth about WHERE
  // reference-watch records proposals — PLAN.md vs the app's issue tracker.
  // Read-only; null until loaded (falls back to the generic PLAN.md wording).
  const [workTracker, setWorkTracker] = useState(null);

  // Track an explicit fetch error separately from `refs` so a transient
  // failure doesn't blank the list — stale-but-valid is far better UX
  // than "no refs configured" appearing when the server hiccups.
  const [fetchError, setFetchError] = useState(null);
  const loadRefs = useCallback(async () => {
    setRefreshing(true);
    const res = await listReferenceRepos(appId, { silent: true }).catch((e) => ({ __error: e?.message || 'Failed to load references' }));
    if (res && res.__error) {
      setFetchError(res.__error);
    } else {
      setFetchError(null);
      setRefs(res?.referenceRepos || []);
    }
    setRefreshing(false);
    setInitialLoading(false);
  }, [appId]);

  useEffect(() => {
    loadRefs();
  }, [loadRefs]);

  useEffect(() => {
    let cancelled = false;
    getAppWorkTracker(appId)
      .then((info) => { if (!cancelled) setWorkTracker(info?.resolved || null); })
      .catch(() => { if (!cancelled) setWorkTracker(null); });
    return () => { cancelled = true; };
  }, [appId]);

  const handleAdd = useSingleFlight(async (form) => {
    const created = await addReferenceRepo(appId, form, { silent: true }).catch((e) => { toast.error(e.message || 'Add failed'); return null; });
    if (!created) return;
    toast.success(`Added "${created.name}"`);
    setShowAdd(false);
    setRefs((prev) => [...prev.filter((r) => r.id !== created.id), created]);
  });

  // Replace one row with the record a mutation returned; no list refetch.
  const applyRef = (updated) => setRefs((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));

  const [confirmingDeleteId, setConfirmingDeleteId] = useState(null);
  const [removingIds, setRemovingIds] = useState(() => new Set());
  const handleDelete = async (ref) => {
    setConfirmingDeleteId(null);
    // Only mutate local state on success — otherwise the row vanishes from
    // the UI while the server still has the ref.
    const ok = await deleteReferenceRepo(appId, ref.id, { silent: true })
      .then(() => true)
      .catch((e) => { toast.error(e.message || 'Delete failed'); return false; });
    if (!ok) return;
    setRemovingIds((prev) => new Set(prev).add(ref.id));
  };

  const handleRowExited = (id) => {
    setRemovingIds((prev) => { const n = new Set(prev); n.delete(id); return n; });
    setRefs((prev) => prev.filter((r) => r.id !== id));
    setSnapshots((prev) => { const n = { ...prev }; delete n[id]; return n; });
  };

  const handleCheck = async (ref) => {
    // Add this ref's id to the in-flight set so its spinner stays on
    // while it runs, even if a different ref's check completes first.
    setCheckingIds((prev) => { const n = new Set(prev); n.add(ref.id); return n; });
    const snap = await checkReferenceRepo(appId, ref.id, { silent: true }).catch((e) => {
      toast.error(e.message || 'Check failed');
      return null;
    });
    setCheckingIds((prev) => { const n = new Set(prev); n.delete(ref.id); return n; });
    if (!snap) {
      // Clear any stale snapshot — the user just saw a check failure, so
      // leaving a previous commit list expandable would mislead them into
      // thinking the listed commits are still the most recent unreviewed
      // ones (they may not be; the failed check might've been triggered
      // by upstream HEAD moving).
      setSnapshots((prev) => { const n = { ...prev }; delete n[ref.id]; return n; });
      loadRefs();
      return;
    }
    setSnapshots((prev) => ({ ...prev, [ref.id]: snap }));
    if (snap.stale) {
      toast.error(`${ref.name}: latest check failed — showing the saved result from ${formatDateTime(snap.fetchedAt)}. Retry before relying on it.`);
      loadRefs();
      return;
    }
    const commitMsg = `${ref.name}: ${newCountLabel(snap)} new commit${snap.commitCount === 1 && !snap.truncated ? '' : 's'}`;
    if (snap.analysis?.queued) {
      toast.success(`${commitMsg} — analysis task queued`);
    } else if (snap.analysis?.reason === 'duplicate') {
      toast.success(`${commitMsg} — analysis already queued`);
    } else if (snap.analysis?.reason === 'analysis-trigger-failed') {
      // Single combined toast — the prior two-toast pattern (success then
      // error) made the failure easy to miss when both fired together.
      toast.error(`${commitMsg} — but failed to queue analysis task`);
    } else {
      toast.success(commitMsg);
    }
    loadRefs();
  };

  // This visit's check, else the saved result of a healthy earlier one (e.g. a
  // scheduled run) that still holds unreviewed commits.
  const snapshotFor = (ref) => {
    if (snapshots[ref.id]) return snapshots[ref.id];
    const saved = ref.lastKnownGoodSnapshot;
    return ref.status === 'ok' && saved && (saved.reviewHead ?? saved.head) !== ref.lastReviewedSha ? saved : undefined;
  };

  const handleMarkReviewed = async (ref) => {
    const sha = reviewableHead(snapshotFor(ref));
    if (!sha) return;
    // Only show the success toast / clear the snapshot on a successful
    // PATCH. Otherwise the UI claims the ref was reviewed while the server
    // still has the old lastReviewedSha — which gets confusing fast since
    // the next "Check" rediscovers the same commits.
    const updated = await markReferenceRepoReviewed(appId, ref.id, sha, { silent: true })
      .catch((e) => { toast.error(e.message || 'Mark reviewed failed'); return null; });
    if (!updated) return;
    applyRef(updated);
    toast.success(`Marked ${ref.name} reviewed up to ${sha.slice(0, 8)}`);
    setSnapshots((prev) => { const n = { ...prev }; delete n[ref.id]; return n; });
  };

  const handleSaveEdit = async (ref, draft) => {
    // Keep the editor open on a failed PATCH — losing the user's draft on
    // a transient network blip is the worst possible outcome here. They
    // can re-click Save, or click Cancel to discard.
    const updated = await updateReferenceRepo(appId, ref.id, draft, { silent: true })
      .catch((e) => { toast.error(e.message || 'Update failed'); return null; });
    if (!updated) return false;
    applyRef(updated);
    // A commit list fetched from the old URL or branch must not stay
    // available to "Mark reviewed".
    if (updated.repoUrl !== ref.repoUrl || updated.branch !== ref.branch) {
      setSnapshots((prev) => { const n = { ...prev }; delete n[ref.id]; return n; });
    }
    return true;
  };

  if (initialLoading) {
    return <div className="text-gray-400 text-sm">Loading references…</div>;
  }

  return (
    <div className="space-y-3">
      <UnsavedChangesConfirm guard={guard} question="Discard your unsaved reference changes?" label="Discard unsaved reference changes" onDiscard={guard.proceed} />
      <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap">
        <div>
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <GitBranch size={14} /> Reference Repos
            {refreshing && <RefreshCw size={11} className="animate-spin text-gray-500" />}
          </h2>
          <p className="text-xs text-port-text-muted mt-0.5">
            Upstream repos {appName} watches for clean-room reimplementation. The <code className="text-port-accent">reference-watch</code> task runs on demand unless you schedule it in <Link to={`/apps/${encodeURIComponent(appId)}/automation`} className="text-port-accent hover:underline">Automation</Link>. Each run fetches each one, runs a security screen, and — for adoption-worthy commits — records {refWatchDestination(workTracker)}. No source-code edits, no separate review file.
          </p>
        </div>
        <button
          onClick={() => setShowAdd(true)}
          className="port-btn port-btn-tint px-3 py-1.5 rounded text-xs gap-1 shrink-0"
        >
          <Plus size={14} /> Add reference
        </button>
      </div>

      {showAdd && (
        <AddRefForm onSubmit={handleAdd} onCancel={() => setShowAdd(false)} onDirtyChange={report} />
      )}

      {fetchError && (
        <div role="status" className="bg-port-error/10 border border-port-error/40 text-port-error text-xs rounded p-2 flex flex-wrap items-center gap-2">
          <AlertCircle size={12} /> Failed to load references: {fetchError}.{refs.length > 0 && ' Showing last known data.'}
          <button type="button" onClick={loadRefs} className="rounded border border-port-error/40 px-2 py-1 hover:bg-port-error/20">Retry</button>
        </div>
      )}

      {refs.length === 0 ? !fetchError && (
        <div className="bg-port-card border border-port-border rounded-lg p-4 text-center text-gray-500 text-sm">
          No reference repos configured.
        </div>
      ) : (
        <div>
          {refs.map((ref) => (
            <CollapsibleListItem key={ref.id} removing={removingIds.has(ref.id)} onExited={() => handleRowExited(ref.id)}>
            <RefRow
              reference={ref}
              snapshot={snapshotFor(ref)}
              checking={checkingIds.has(ref.id)}
              onCheck={() => handleCheck(ref)}
              onMarkReviewed={() => handleMarkReviewed(ref)}
              confirmingDelete={confirmingDeleteId === ref.id}
              onDelete={() => setConfirmingDeleteId(ref.id)}
              onConfirmDelete={() => handleDelete(ref)}
              onCancelDelete={() => setConfirmingDeleteId(null)}
              onSaveEdit={(draft) => handleSaveEdit(ref, draft)}
              onDirtyChange={report}
            />
            </CollapsibleListItem>
          ))}
        </div>
      )}
    </div>
  );
}

function StatusBadge({ status, lastError }) {
  if (status === 'stale') {
    return (
      <span className="px-1.5 py-0.5 bg-port-warning/20 text-port-warning text-[10px] rounded inline-flex items-center gap-1" title={lastError || 'Latest check failed; showing a saved result'}>
        <AlertCircle size={10} /> stale
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="px-1.5 py-0.5 bg-port-error/20 text-port-error text-[10px] rounded inline-flex items-center gap-1" title={lastError || 'Last check failed'}>
        <AlertCircle size={10} /> error
      </span>
    );
  }
  if (status === 'needs-clone') {
    return <span className="px-1.5 py-0.5 bg-gray-500/20 text-gray-400 text-[10px] rounded">unscanned</span>;
  }
  return (
    <span className="px-1.5 py-0.5 bg-port-success/20 text-port-success text-[10px] rounded inline-flex items-center gap-1">
      <CheckCircle size={10} /> ok
    </span>
  );
}

function RefRow({ reference, snapshot, checking, confirmingDelete, onCheck, onMarkReviewed, onDelete, onConfirmDelete, onCancelDelete, onSaveEdit, onDirtyChange }) {
  const [editing, setEditing] = useState(false);
  const lastReviewedShort = reference.lastReviewedSha ? reference.lastReviewedSha.slice(0, 8) : null;
  const lastCheckedAgo = reference.lastCheckedAt ? formatDateTime(reference.lastCheckedAt) : 'never';
  const commitCount = snapshot?.commitCount;
  const reviewHead = reviewableHead(snapshot);

  return (
    <div className="bg-port-card border border-port-border rounded-lg p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-white truncate">{reference.name}</span>
            <StatusBadge status={reference.status} lastError={reference.lastError} />
            {commitCount > 0 && (
              <span className="px-1.5 py-0.5 bg-port-warning/20 text-port-warning text-[10px] rounded">
                {newCountLabel(snapshot)} new
              </span>
            )}
          </div>
          <div className="text-xs text-gray-500 truncate mt-0.5" title={reference.repoUrl}>
            {reference.repoUrl} <span className="text-gray-600">·</span> {reference.branch || 'main'}
          </div>
          <div className="text-[10px] text-gray-600 mt-0.5">
            Last reviewed: <span className="font-mono">{lastReviewedShort || '—'}</span>
            <span className="mx-1">·</span>
            Last checked: {lastCheckedAgo}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={onCheck}
            disabled={checking}
            className="port-studio-btn port-btn-tint px-2 py-1 rounded text-xs gap-1 disabled:opacity-50"
            title="Fetch upstream and list new commits"
          >
            <RefreshCw size={12} className={checking ? 'animate-spin' : ''} /> Check
          </button>
          {reviewHead && reviewHead !== reference.lastReviewedSha && (
            <button
              onClick={onMarkReviewed}
              className="px-2 py-1 bg-port-success/20 text-port-success hover:bg-port-success/30 rounded text-xs"
              title={`Pin lastReviewedSha = ${reviewHead.slice(0, 8)}`}
            >
              Mark reviewed
            </button>
          )}
          <button
            onClick={() => setEditing(true)}
            className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-1 text-gray-400 hover:text-white rounded"
            title="Edit reference" aria-label="Edit reference"
          >
            <Edit3 size={12} />
          </button>
          {confirmingDelete ? (
            <ConfirmButtonPair
              prompt="Remove?"
              confirmText="Remove"
              onConfirm={onConfirmDelete}
              onCancel={onCancelDelete}
              ariaLabel={`Confirm remove ${reference.name}`}
            />
          ) : (
            <button
              onClick={onDelete}
              className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-1 text-gray-400 hover:text-port-error rounded"
              title="Remove this reference" aria-label="Remove this reference"
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <EditRefForm reference={reference} onCancel={() => setEditing(false)} onDirtyChange={onDirtyChange}
          onSave={async (draft) => { if (await onSaveEdit(draft)) setEditing(false); }} />
      ) : reference.notes ? (
        <div className="text-xs text-gray-400 whitespace-pre-wrap border-l-2 border-port-border pl-2">
          {reference.notes}
        </div>
      ) : null}

      {snapshot?.stale && (
        <div role="status" className="bg-port-warning/10 border border-port-warning/40 text-port-warning text-xs rounded p-2 inline-flex items-center gap-2">
          <AlertCircle size={12} /> Latest check failed. Showing saved results from {formatDateTime(snapshot.fetchedAt)} ({formatDurationMs(snapshot.staleAgeMs)} old); retry before marking this reference reviewed. {snapshot.error?.message || reference.lastError}
        </div>
      )}

      {snapshot?.commits?.length > 0 && (
        <details className="text-xs text-gray-300">
          <summary className="cursor-pointer text-gray-400 hover:text-white">
            View {snapshot.commits.length} new commit{snapshot.commits.length === 1 ? '' : 's'}
          </summary>
          <ul className="mt-1 ml-2 space-y-0.5 font-mono text-[11px]">
            {snapshot.commits.map((c) => (
              <li key={c.sha} className="truncate">
                <span className="text-port-accent">{c.sha.slice(0, 8)}</span>
                <span className="mx-1 text-gray-500">·</span>
                <span className="text-gray-200">{c.subject}</span>
                <span className="mx-1 text-gray-600">—</span>
                <span className="text-gray-500">{c.author}, {c.date.slice(0, 10)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

// Fields shared by the add and edit forms.
function RefFields({ form, setForm, autoFocusName = false }) {
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <FormField label="Display name" labelClassName={FIELD_LABEL_CLASS}>
          <input
            autoFocus={autoFocusName}
            value={form.name}
            onChange={set('name')}
            placeholder="Display name (e.g. phosphene)"
            className={FIELD_INPUT_CLASS}
          />
        </FormField>
        <FormField label="Branch" labelClassName={FIELD_LABEL_CLASS}>
          <input
            value={form.branch}
            onChange={set('branch')}
            placeholder="Branch (default: main)"
            className={FIELD_INPUT_CLASS}
          />
        </FormField>
      </div>
      <FormField label="Repo URL or local path" labelClassName={FIELD_LABEL_CLASS}>
        <input
          value={form.repoUrl}
          onChange={set('repoUrl')}
          placeholder="Repo URL (https://github.com/owner/repo.git) or local path"
          className={FIELD_INPUT_CLASS}
        />
      </FormField>
      <textarea
        aria-label="Repo notes"
        value={form.notes}
        onChange={set('notes')}
        rows={3}
        placeholder="Notes — what features in our app use this repo? (Helps the watch agent prioritize.)"
        className={FIELD_INPUT_CLASS}
      />
    </>
  );
}

// A form's values, reporting under `id` whether they differ from what it opened with.
function useRefForm(id, onDirtyChange, initial) {
  const [opened] = useState(initial);
  const [form, setForm] = useState(opened);
  const dirty = Object.keys(opened).some((key) => form[key] !== opened[key]);
  useEffect(() => { onDirtyChange(id, dirty); }, [id, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(id, false), [id, onDirtyChange]);
  return [form, setForm];
}

// Mounted only while editing, so the draft is seeded once and a parent
// refresh cannot clobber what the user is typing.
function EditRefForm({ reference, onSave, onCancel, onDirtyChange }) {
  const [form, setForm] = useRefForm(reference.id, onDirtyChange, {
    name: reference.name,
    repoUrl: reference.repoUrl,
    branch: reference.branch || 'main',
    notes: reference.notes || '',
  });
  const submit = (e) => {
    e.preventDefault();
    onSave({
      name: form.name.trim(),
      repoUrl: form.repoUrl.trim(),
      branch: form.branch.trim() || 'main',
      notes: form.notes.trim(),
    });
  };
  return (
    <form onSubmit={submit} className="space-y-2">
      <RefFields form={form} setForm={setForm} />
      <div className="flex gap-1">
        <button type="submit" className="port-studio-btn port-btn-tint px-2 py-1 rounded text-xs">
          Save
        </button>
        <button type="button" onClick={onCancel} className="px-2 py-1 text-gray-400 hover:text-white rounded text-xs inline-flex items-center gap-1">
          <X size={12} /> Cancel
        </button>
      </div>
    </form>
  );
}

function AddRefForm({ onSubmit, onCancel, onDirtyChange }) {
  const [form, setForm] = useRefForm('new', onDirtyChange, { name: '', repoUrl: '', branch: 'main', notes: '' });
  const submit = (e) => {
    e.preventDefault();
    if (!form.name.trim() || !form.repoUrl.trim()) return;
    onSubmit({
      name: form.name.trim(),
      repoUrl: form.repoUrl.trim(),
      branch: form.branch.trim() || undefined,
      notes: form.notes.trim() || undefined,
    });
  };
  return (
    <form onSubmit={submit} className="bg-port-card border border-port-accent/40 rounded-lg p-3 space-y-2">
      <RefFields form={form} setForm={setForm} autoFocusName />
      <div className="flex gap-2">
        <button type="submit" className="port-studio-btn port-studio-btn-primary">Add</button>
        <button type="button" onClick={onCancel} className="px-3 py-1.5 text-gray-400 hover:text-white text-xs">Cancel</button>
      </div>
    </form>
  );
}
