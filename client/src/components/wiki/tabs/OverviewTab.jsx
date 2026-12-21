import { useState, useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from '../../../lib/router/index.js';
import { getCosJobs, triggerCosJob } from '../../../services/apiAgents.js';
import { getNote } from '../../../services/apiNotes.js';
import { FolderOpen, RefreshCw, AlertTriangle } from '../../icons';
import { timeAgo, formatDateTime } from '../../../lib/formatters';
import { stripNoteFrontmatter } from '../../../lib/noteFrontmatter.js';
import { WIKI_CATEGORIES, PageTypeIcon } from '../constants.jsx';
import MarkdownOutput from '../../cos/MarkdownOutput';
import useAsyncAction from '../../../hooks/useAsyncAction.js';
import toast from '../../ui/Toast';

const LINT_REPORT_PATH = 'wiki/lint-report.md';

const WIKI_JOB_ID = 'job-wiki-maintenance';
const CARD_CLASS = 'bg-port-card border border-port-border rounded-lg p-4 text-center hover:border-port-accent focus-visible:border-port-accent';
const ACTION_CLASS = 'inline-flex items-center min-h-[44px] rounded border border-port-border px-3 text-sm text-port-accent hover:border-port-accent hover:text-white';

// Reads the maintenance job's real state; 'unavailable' keeps a failed fetch
// from reading as "off". Read-only: never runs the job.
function WikiMaintenanceStatus() {
  const [state, setState] = useState({ status: 'loading', job: null });

  useEffect(() => {
    let cancelled = false;
    getCosJobs({ silent: true, view: 'summary' })
      .then(data => {
        if (cancelled) return;
        const job = (data?.jobs || []).find(j => j.id === WIKI_JOB_ID) || null;
        setState({ status: 'ready', job });
      })
      .catch(() => { if (!cancelled) setState({ status: 'unavailable', job: null }); });
    return () => { cancelled = true; };
  }, []);

  const { status, job } = state;
  if (status === 'loading') return null;
  if (status === 'unavailable') {
    return <p className="text-xs text-gray-600 mt-1">Wiki maintenance job status is unavailable right now.</p>;
  }
  if (job?.enabled) {
    return (
      <p className="text-xs text-gray-600 mt-1">
        Weekly wiki maintenance is on
        {job.nextRunAt ? <> — next run {formatDateTime(job.nextRunAt)}</> : null}.
      </p>
    );
  }
  return <p className="text-xs text-gray-400 mt-1">Weekly wiki maintenance is off.</p>;
}

export default function OverviewTab({ vaultId, stats, notes, allNotes, onRefresh, scanStatus = 'ready', scanError }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [lintReport, setLintReport] = useState(null);
  const [loadingLint, setLoadingLint] = useState(false);
  const [lintError, setLintError] = useState(false);

  const [runMaintenance, triggering] = useAsyncAction(async () => {
    const result = await triggerCosJob(WIKI_JOB_ID, { silent: true });
    toast.success(result.duplicate
      ? result.reason || 'Wiki maintenance is already queued'
      : result.started ? 'Wiki maintenance started' : 'Wiki maintenance queued');
  });

  const scanReady = scanStatus === 'ready';
  const writeBlockedReason = scanReady ? undefined : scanError?.message
    || (scanStatus === 'failed' ? 'Could not load this vault’s notes.' : 'Loading this vault’s notes.');
  const lintExists = allNotes?.some(n => n.path === LINT_REPORT_PATH);

  const openBrowse = ({ note, folder, create } = {}) => {
    const next = new URLSearchParams(searchParams);
    next.delete('tag');
    for (const [key, value] of Object.entries({ note, folder, create })) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    navigate({ pathname: '/wiki/browse', search: next.toString() });
  };

  // Each load gets a generation; a response from a superseded load (vault switched, Retry, report removed) is dropped.
  const lintRequestRef = useRef(0);

  useEffect(() => {
    if (lintExists) loadLintReport();
    else {
      lintRequestRef.current++;
      setLoadingLint(false);
      setLintReport(null);
      setLintError(false);
    }
  }, [vaultId, lintExists]);

  // A failed read is kept distinct from "no report yet" so it never reads as an absent report.
  const loadLintReport = () => {
    const requestId = ++lintRequestRef.current;
    const isCurrent = () => requestId === lintRequestRef.current;
    setLoadingLint(true);
    setLintError(false);
    setLintReport(null);
    getNote(vaultId, LINT_REPORT_PATH, { silent: true })
      .then(data => {
        if (!isCurrent()) return;
        if (data?.error) throw new Error(data.error);
        setLintReport(data);
      })
      .catch(() => { if (isCurrent()) { setLintReport(null); setLintError(true); } })
      .finally(() => { if (isCurrent()) setLoadingLint(false); });
  };

  const recentPages = useMemo(() =>
    [...notes].sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt)).slice(0, 10),
    [notes]
  );

  return (
    <div className="space-y-6">
      <section className="bg-port-card border border-port-border rounded-lg p-4">
        <h2 className="text-sm font-medium text-white mb-3">Quick Actions</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => openBrowse({ folder: 'raw', create: 'raw' })} disabled={!scanReady} title={writeBlockedReason} className={`${ACTION_CLASS} disabled:opacity-50`}>Add raw source</button>
          <button type="button" onClick={() => openBrowse()} className={ACTION_CLASS}>Browse wiki</button>
          <button type="button" onClick={runMaintenance} disabled={triggering || !scanReady} title={writeBlockedReason} className={`${ACTION_CLASS} disabled:opacity-50`}>
            {triggering ? 'Starting maintenance…' : 'Run maintenance now'}
          </button>
          <Link to="/cos/jobs" className="px-2 text-sm text-port-accent hover:underline">System Tasks</Link>
        </div>
        <WikiMaintenanceStatus />
      </section>

      {/* Stats grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
        <button type="button" onClick={() => openBrowse({ folder: 'raw' })} className={CARD_CLASS}>
          <FolderOpen className="w-5 h-5 text-gray-400 mx-auto mb-1" />
          <div className="text-2xl font-bold text-white">{scanReady ? stats.rawSources : '—'}</div>
          <div className="text-xs text-gray-500">Raw Sources</div>
        </button>
        {WIKI_CATEGORIES.map(cat => (
          <button type="button" key={cat.key} onClick={() => openBrowse({ folder: cat.folder })} className={CARD_CLASS}>
            <cat.icon className={`w-5 h-5 ${cat.textClass} mx-auto mb-1`} />
            <div className="text-2xl font-bold text-white">{scanReady ? stats[cat.key] : '—'}</div>
            <div className="text-xs text-gray-500">{cat.label}</div>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Recent activity */}
        <div className="bg-port-card border border-port-border rounded-lg">
          <div className="px-4 py-2 border-b border-port-border flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-white">Recent Activity</h2>
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh"
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded border border-port-border bg-port-bg/50 text-gray-400 hover:text-white hover:border-port-accent/50 transition-colors"
            >
              <RefreshCw size={14} />
            </button>
          </div>
          <div className="divide-y divide-port-border/50">
            {recentPages.length === 0 ? (
              scanReady && <div className="p-4 text-center text-gray-500 text-sm">No wiki pages yet. Create a page or add a raw source to get started.</div>
            ) : recentPages.map(note => (
              <button
                key={note.path}
                onClick={() => openBrowse({ note: note.path })}
                className="w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-port-bg/50 transition-colors"
              >
                <PageTypeIcon folder={note.folder} />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-white truncate">{note.name}</div>
                  <div className="text-xs text-gray-500">{note.folder}</div>
                </div>
                <span className="text-xs text-gray-500 shrink-0">{timeAgo(note.modifiedAt)}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Lint report / health */}
        <div className="bg-port-card border border-port-border rounded-lg">
          <div className="px-4 py-3 border-b border-port-border flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-white">Health Report</h2>
            {lintReport && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-500">Updated {timeAgo(lintReport.modifiedAt)}</span>
                <button
                  type="button"
                  onClick={() => openBrowse({ note: LINT_REPORT_PATH })}
                  className="px-2.5 py-1 rounded border border-port-border bg-port-bg/50 text-xs font-medium text-port-accent hover:border-port-accent/50 hover:text-white transition-colors"
                >
                  Open full report
                </button>
              </div>
            )}
          </div>
          <div className="p-4">
            {loadingLint ? (
              <div className="flex items-center justify-center h-20">
                <RefreshCw size={16} className="animate-spin text-port-accent" />
              </div>
            ) : lintError ? (
              <div className="text-center py-6">
                <p className="text-sm text-gray-500">Couldn't load the health report</p>
                <button
                  type="button"
                  onClick={loadLintReport}
                  className="mt-2 px-3 py-1.5 rounded border border-port-border bg-port-bg/50 text-xs font-medium text-port-accent hover:border-port-accent/50 hover:text-white transition-colors"
                >
                  Retry
                </button>
              </div>
            ) : lintReport ? (
              <div className="text-sm text-gray-300 max-h-64 overflow-auto">
                {lintReport.content?.trim() ? <MarkdownOutput content={stripNoteFrontmatter(lintReport.content)} baseLevel={3} /> : <p className="text-gray-500">Report empty</p>}
              </div>
            ) : scanReady && (
              <div className="text-center py-6">
                <AlertTriangle size={24} className="text-gray-600 mx-auto mb-2" />
                <p className="text-sm text-gray-500">No lint report yet</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
