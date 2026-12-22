import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from '../lib/router/index.js';
import {
  Layers, GitBranch, SquareTerminal, ListChecks, Save, RotateCcw,
  Trash2, FolderGit2, AlertCircle, CheckCircle2, ArrowRight
} from '../components/icons';
import toast from '../components/ui/Toast';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { timeAgo } from '../lib/formatters';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';
import { pluralize } from '../lib/textUtils';
import {
  listWorkspaceContexts,
  getWorkspaceContext,
  saveWorkspaceContext,
  restoreWorkspaceContext,
  deleteWorkspaceContext,
} from '../services/apiGit.js';

// Light-weight project switcher (#902): pick a project to see, save and compare
// its working context — git branch, in-repo shell sessions, scoped tasks.
// Deep-linkable: /workspace-contexts (list) and /workspace-contexts/:appId.

function StatChip({ icon: Icon, singular, value }) {
  return (
    <div className="flex items-center gap-1.5 text-xs text-gray-400">
      <Icon size={13} />
      <span>{pluralize(value, singular)}</span>
    </div>
  );
}

const BRANCH_LABELS = {
  true: 'Branch matches the saved one',
  false: 'Branch differs from the saved one',
};

function ComparisonResult({ comparison, navigate }) {
  const live = comparison.shellSessions || [];
  const gone = comparison.missingShellSessionIds || [];
  return (
    <div className="border-t border-port-border pt-2 space-y-1.5" data-testid="comparison-result">
      <div className="text-xs uppercase tracking-wide text-gray-500">Compared with now</div>
      <div className="text-sm text-gray-300">{BRANCH_LABELS[comparison.branchMatches] ?? 'Branch unknown (none saved)'}</div>
      <ul className="space-y-1">
        {live.map(s => (
          <li key={s.sessionId} className="flex items-center justify-between text-sm bg-port-bg rounded px-2 py-1">
            <span className="text-gray-300 truncate"><span className="text-port-success mr-2">live</span>{s.label || s.kind || 'shell'}</span>
            <button
              onClick={() => navigate(`/shell/${s.sessionId}`)}
              className="text-port-accent hover:underline flex items-center gap-1 shrink-0"
            >
              Open <ArrowRight size={12} />
            </button>
          </li>
        ))}
        {gone.map(id => (
          <li key={id} className="text-sm bg-port-bg rounded px-2 py-1 text-gray-500">
            <span className="text-port-warning mr-2">gone</span>{id}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ContextDetail({ appId }) {
  const navigate = useNavigate();
  const [ctx, setCtx] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  // Result of the last "Compare with now" — read-only; nothing is re-attached.
  const [comparison, setComparison] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setCtx(await getWorkspaceContext(appId, { silent: true }));
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    }
    setLoading(false);
  }, [appId]);

  useEffect(() => { load(); }, [load]);

  const [save, saving] = useAsyncAction(async () => {
    const saved = await saveWorkspaceContext(appId, { silent: true });
    toast.success('Workspace context saved');
    setComparison(null);
    await load();
    return saved;
  }, { errorMessage: 'Failed to save context' });

  const [restore, restoring] = useAsyncAction(async () => {
    const result = await restoreWorkspaceContext(appId, { silent: true });
    setComparison(result?.restorable ? { ...result.restorable, savedAt: result.saved?.savedAt } : null);
    toast.success('Compared with saved context');
    await load();
    return result;
  }, { errorMessage: 'Failed to compare context' });

  const [removeSaved, removing] = useAsyncAction(async () => {
    await deleteWorkspaceContext(appId, { silent: true });
    toast.success('Saved context cleared');
    setComparison(null);
    await load();
  }, { errorMessage: 'Failed to clear context' });

  if (loading) {
    return <PageSkeleton header="none" label="Loading workspace context" cards={2} sidebar={false} />;
  }
  if (loadError || !ctx) {
    const notFound = loadError?.status === 404;
    return (
      <div className="space-y-3">
        <button onClick={() => navigate('/workspace-contexts')} className="text-gray-400 hover:text-white text-sm">
          ← All projects
        </button>
        {notFound
          ? <div className="text-gray-500 text-sm">No project with this id</div>
          : <ListLoadError what="workspace context" error={loadError} onRetry={load} />}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <button
            onClick={() => navigate('/workspace-contexts')}
            className="text-gray-400 hover:text-white text-sm"
          >
            ← All projects
          </button>
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <FolderGit2 size={18} /> {ctx.appName}
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={save}
            disabled={saving || restoring || removing}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-sm disabled:opacity-50"
          >
            <Save size={14} /> Save context
          </button>
          <button
            onClick={restore}
            disabled={restoring || saving || removing || !ctx.saved}
            title={ctx.saved ? 'Reconcile the saved context against what is live now' : 'Nothing saved yet'}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-port-card border border-port-border text-gray-200 hover:bg-port-border text-sm disabled:opacity-40"
          >
            <RotateCcw size={14} /> Compare with now
          </button>
          {ctx.saved && (
            <button
              onClick={removeSaved}
              disabled={removing || restoring || saving}
              aria-label="Delete"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-1.5 px-2 py-1.5 rounded text-port-error hover:bg-port-error/10 text-sm disabled:opacity-50"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Live context */}
      <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
        <div className="text-xs uppercase tracking-wide text-gray-500">Live now</div>
        <div className="flex items-center gap-2 text-sm text-gray-300">
          <GitBranch size={15} />
          {ctx.isRepo
            ? <span>{ctx.branch || '(detached)'}{ctx.dirty ? <span className="text-port-warning ml-2">{ctx.changedFileCount} uncommitted change(s)</span> : <span className="text-port-success ml-2">clean</span>}</span>
            : <span className="text-gray-500">Not a git repo ({ctx.repoPath || 'no path'})</span>}
        </div>

        <div>
          <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
            <SquareTerminal size={13} /> Shell sessions ({ctx.shellSessions.length})
          </div>
          {ctx.shellSessions.length === 0
            ? <div className="text-sm text-gray-600">No live shells rooted in this repo</div>
            : (
              <ul className="space-y-1">
                {ctx.shellSessions.map(s => (
                  <li key={s.sessionId} className="flex items-center justify-between text-sm bg-port-bg rounded px-2 py-1">
                    <span className="text-gray-300 truncate">{s.label || s.kind || 'shell'} <span className="text-gray-600">— {s.cwd}</span></span>
                    <button
                      onClick={() => navigate(`/shell/${s.sessionId}`)}
                      className="text-port-accent hover:underline flex items-center gap-1 shrink-0"
                    >
                      Open <ArrowRight size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </div>

        <div>
          <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
            <ListChecks size={13} /> Open tasks ({ctx.tasks.length})
          </div>
          {ctx.tasks.length === 0
            ? <div className="text-sm text-gray-600">No open tasks scoped to this project</div>
            : (
              <ul className="space-y-1">
                {ctx.tasks.slice(0, 12).map(t => (
                  <li key={t.id} className="flex items-center gap-2 text-sm bg-port-bg rounded px-2 py-1">
                    <span className="text-gray-600 text-xs uppercase shrink-0">{t.status}</span>
                    <span className="text-gray-300 truncate">{t.description}</span>
                  </li>
                ))}
                {ctx.tasks.length > 12 && <li className="text-xs text-gray-600">+{ctx.tasks.length - 12} more</li>}
              </ul>
            )}
        </div>
      </div>

      {/* Saved snapshot */}
      {ctx.saved && (
        <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-2">
          <div className="text-xs uppercase tracking-wide text-gray-500">As you left it · saved {timeAgo(ctx.saved.savedAt)}</div>
          <div className="flex items-center gap-2 text-sm text-gray-400">
            <GitBranch size={14} />
            <span>{ctx.saved.branch || '(none)'}</span>
            {ctx.saved.branch && (ctx.saved.branch === ctx.branch
              ? <span className="text-port-success flex items-center gap-1 text-xs"><CheckCircle2 size={12} /> still checked out</span>
              : <span className="text-port-warning flex items-center gap-1 text-xs"><AlertCircle size={12} /> branch changed</span>)}
          </div>
          <div className="flex items-center gap-4 text-xs text-gray-500">
            <span>{pluralize(ctx.saved.shellSessionIds?.length || 0, 'shell')}</span>
            <span>{pluralize(ctx.saved.taskIds?.length || 0, 'task')}</span>
          </div>
          {comparison && comparison.savedAt === ctx.saved.savedAt && <ComparisonResult comparison={comparison} navigate={navigate} />}
        </div>
      )}
    </div>
  );
}

// The endpoint returns `{ contexts }`; unwrap so useListResource sees the list.
// A malformed body throws instead of collapsing into an empty list.
const fetchContextRows = async () => {
  const data = await listWorkspaceContexts({ silent: true });
  if (!Array.isArray(data?.contexts)) throw new Error('Unexpected workspace contexts response');
  return data.contexts;
};

function ContextList() {
  const navigate = useNavigate();
  const { items: rows, state, error, retry } = useListResource(fetchContextRows);

  if (state === 'loading') {
    return (
      <PageSkeleton
        header="none"
        label="Loading workspace projects"
        layout="grid"
        gridColsClass="sm:grid-cols-2 lg:grid-cols-3"
        cards={3}
      />
    );
  }

  if (state === 'error') {
    return <ListLoadError what="workspace projects" error={error} onRetry={retry} />;
  }

  if (rows.length === 0) {
    return <div className="text-gray-500 text-sm">No active projects. Add an app on the Apps page first.</div>;
  }

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {rows.map(row => (
        <button
          key={row.appId}
          onClick={() => navigate(`/workspace-contexts/${row.appId}`)}
          className="text-left bg-port-card border border-port-border rounded-lg p-4 hover:border-port-accent transition-colors"
        >
          <div className="flex items-center gap-2 text-white font-medium mb-2">
            <FolderGit2 size={16} /> {row.appName}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 mb-2">
            <StatChip icon={SquareTerminal} singular="shell" value={row.shellSessionCount} />
            <StatChip icon={ListChecks} singular="open task" value={row.taskCount} />
          </div>
          <div className="text-xs text-gray-500">
            {row.savedAt
              ? <span className="flex items-center gap-1"><GitBranch size={11} /> {row.savedBranch || '—'} · saved {timeAgo(row.savedAt)}</span>
              : <span>No saved context</span>}
          </div>
        </button>
      ))}
    </div>
  );
}

export default function WorkspaceContexts() {
  const { appId } = useParams();

  return (
    <PageLayout header={<PageHeader icon={Layers} title="Workspace Contexts" />}>
      <div className="max-w-5xl mx-auto space-y-4">
      <p className="text-sm text-gray-500">
        Save each project's working context and compare it with what is live now — the active git branch, the
        shell sessions rooted in its repo, and the tasks scoped to it.
      </p>
      {appId ? <ContextDetail key={appId} appId={appId} /> : <ContextList />}
      </div>
    </PageLayout>
  );
}
