import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { CalendarClock, ChevronRight, RotateCcw } from '../icons';
import toast from '../ui/Toast';
import Pill from '../ui/Pill';
import ListLoadError from '../ui/ListLoadError';
import { applyAutomationOptimizerRun, dismissAutomationOptimizerRun, revertAutomationOptimizerRun } from '../../services/apiAgents.js';
import { useAutomationOptimizer } from '../../hooks/useAutomationOptimizer';
import { describeCron } from '../../lib/cronHelpers';
import { formatDateTime } from '../../lib/formatters';

const RUN_TONES = { proposed: 'warning', applied: 'success', partial: 'warning', reverted: 'muted', failed: 'error', dismissed: 'muted', 'no-change': 'muted' };
const RUN_LABELS = { proposed: 'Waiting for you', applied: 'Applied', partial: 'Partly applied', reverted: 'Reverted', failed: 'Failed', dismissed: 'Dismissed', 'no-change': 'No changes' };
const CHANGE_TONES = { applied: 'text-port-success', proposed: 'text-port-warning', rejected: 'text-port-error', failed: 'text-port-error' };
const CHANGE_LABELS = { applied: 'applied', proposed: 'proposed', rejected: 'refused', failed: 'write failed', reverted: 'reverted', superseded: 'kept (you edited it since)', dismissed: 'dismissed', unchanged: 'already set' };

function describeCadence({ enabled, interval }) {
  if (!enabled) return 'off';
  if (!interval) return 'on · inherits';
  if (interval === 'on-demand') return 'on · on demand';
  return `on · ${describeCron(interval) || interval}`;
}

function ChangeRow({ change }) {
  return (
    <li className="py-1.5 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-gray-200">{change.appName}</span>
        <span className="text-gray-400">{change.taskType}</span>
        <span className={`text-[10px] uppercase tracking-wide ${CHANGE_TONES[change.status] || 'text-gray-500'}`}>{CHANGE_LABELS[change.status] || change.status}</span>
      </div>
      {change.after && (
        <p className="text-gray-400">{describeCadence(change.before)} <span aria-hidden="true">→</span><span className="sr-only">to</span> <span className="text-gray-200">{describeCadence(change.after)}</span></p>
      )}
      <p className="text-gray-500">{change.reason}</p>
      {change.rejection && <p className="text-port-error/90">{change.rejection}</p>}
    </li>
  );
}

function RunCard({ run, onReplace }) {
  const [open, setOpen] = useState(run.status === 'proposed');
  const [busy, setBusy] = useState(null);
  const act = async (kind, call, message) => {
    setBusy(kind);
    const next = await call(run.id, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setBusy(null);
    if (next) {
      onReplace(next);
      toast.success(message);
    }
  };
  const changed = run.changes.filter(change => change.status !== 'unchanged');
  const canApply = run.changes.some(change => change.status === 'proposed');
  const canRevert = run.changes.some(change => change.status === 'applied');
  return (
    <li className="rounded-lg border border-port-border/60 bg-port-bg/40">
      <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open} className="flex w-full items-start gap-2 px-3 py-2 text-left pointer-coarse:min-h-11">
        <ChevronRight aria-hidden="true" className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500 transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-gray-400">{formatDateTime(run.createdAt)}</span>
            <Pill tone={RUN_TONES[run.status] || 'muted'} size="xs">{RUN_LABELS[run.status] || run.status}</Pill>
            <span className="text-[11px] text-gray-500">{changed.length} {changed.length === 1 ? 'change' : 'changes'}</span>
          </span>
          <span className={`mt-0.5 block text-xs text-gray-200 ${open ? '' : 'line-clamp-2'}`}>{run.summary}</span>
        </span>
      </button>
      {open && (
        <div className="border-t border-port-border/60 px-3 pb-3">
          {changed.length > 0 ? <ul className="divide-y divide-port-border/40">{changed.map(change => <ChangeRow key={`${change.appId}:${change.taskType}`} change={change} />)}</ul> : <p className="py-2 text-xs text-gray-500">Every automation already matched the plan.</p>}
          {run.notes?.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-gray-400">
              {run.notes.map(note => <li key={note}>{note}</li>)}
            </ul>
          )}
          {(canApply || canRevert) && (
            <div className="mt-2 flex flex-wrap gap-2">
              {canApply && (
                <button type="button" disabled={!!busy} onClick={() => act('apply', applyAutomationOptimizerRun, 'Plan applied')} className="port-btn port-btn-tint rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 pointer-coarse:min-h-11">
                  {busy === 'apply' ? 'Applying…' : 'Apply changes'}
                </button>
              )}
              {canApply && (
                <button type="button" disabled={!!busy} onClick={() => act('dismiss', dismissAutomationOptimizerRun, 'Plan dismissed')} className="rounded-lg border border-port-border px-3 py-1.5 text-xs text-gray-300 hover:text-white disabled:opacity-50 pointer-coarse:min-h-11">
                  Dismiss
                </button>
              )}
              {canRevert && (
                <button type="button" disabled={!!busy} onClick={() => act('revert', revertAutomationOptimizerRun, 'Run reverted')} className="inline-flex items-center gap-1 rounded-lg border border-port-border px-3 py-1.5 text-xs text-gray-300 hover:text-white disabled:opacity-50 pointer-coarse:min-h-11">
                  <RotateCcw size={12} aria-hidden="true" /> {busy === 'revert' ? 'Reverting…' : 'Revert this run'}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** The optimizer's schedule changes, newest first, with apply, dismiss and revert in place. */
export default function AutomationOptimizerChanges({ limit = 5 }) {
  const { state, loading, error, refetch, replaceRun } = useAutomationOptimizer();
  const [showAll, setShowAll] = useState(false);
  const runs = state?.runs || [];
  const waiting = runs.filter(run => run.status === 'proposed').length;
  const visible = showAll ? runs : runs.slice(0, limit);
  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="optimizer-changes-heading" className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-gray-500">
        <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" /> Optimizer changes
        {waiting > 0 && <Pill tone="warning" size="xs">{waiting} waiting</Pill>}
      </h3>
      <Link to="/cos/config" className="text-[11px] text-port-accent hover:underline">Optimizer settings</Link>
    </div>
  );
  const shell = (body) => (
    <section className="rounded-lg border border-port-border/60 bg-port-card/40 p-3" aria-labelledby="optimizer-changes-heading">
      {header}
      {body}
    </section>
  );
  // A failed read must never read as "has not run yet"; retained runs stay visible under the alert.
  const retryRow = error && <div className="mt-2"><ListLoadError what="optimizer changes" error={error} onRetry={refetch} /></div>;
  if (!state) {
    return shell(retryRow || <p role="status" className="mt-2 text-xs text-gray-500">{loading ? 'Loading optimizer changes…' : 'Optimizer changes are not available yet.'}</p>);
  }
  return shell(
    <>
      {retryRow}
      {runs.length === 0 ? (
        <p className="mt-2 text-xs text-gray-500">The Automation Schedule Optimizer has not run yet. Turn it on in System Tasks, or run it from Optimizer settings.</p>
      ) : (
        <>
          <ul className="mt-2 space-y-2">{visible.map(run => <RunCard key={run.id} run={run} onReplace={replaceRun} />)}</ul>
          {runs.length > limit && (
            <button type="button" aria-expanded={showAll} onClick={() => setShowAll(value => !value)} className="mt-2 rounded border border-port-border px-2.5 py-1 text-[11px] text-gray-400 hover:text-white pointer-coarse:min-h-11">
              {showAll ? 'Show fewer' : `Show all ${runs.length}`}
            </button>
          )}
        </>
      )}
    </>
  );
}
