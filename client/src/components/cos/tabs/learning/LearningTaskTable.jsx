import { Fragment, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from '../../../icons';
import { formatDateTime, formatDurationMs } from '../../../../lib/formatters';
import { getSuccessRateColor, runsLabel } from './learningPresentation';

const RECENT_MS = 30 * 24 * 60 * 60 * 1000;

const duration = (ms) => (ms ? formatDurationMs(ms) : '—');
// A failed run whose failure carried no message leaves nothing to name.
const lastFailureLabel = (task) => task.lastFailure?.category ?? (task.failed > 0 ? 'Not recorded' : '—');

// Narrow layouts drop these columns; the row details repeat them.
const WIDE_ONLY = 'hidden @2xl:table-cell';

function TaskDetails({ task }) {
  const { lastFailure, errors } = task;
  return (
    <dl className="grid gap-x-3 gap-y-1 grid-cols-[auto_1fr] text-port-text-muted">
      <dt className="text-port-text-muted">Outcomes</dt>
      <dd>{task.succeeded} succeeded, {task.failed} failed</dd>
      <dt className="text-port-text-muted">Duration</dt>
      <dd>average {duration(task.avgDurationMs)}, estimate {duration(task.p80DurationMs ?? task.avgDurationMs)}, longest success {duration(task.maxDurationMs)}</dd>
      <dt className="text-port-text-muted">Last run</dt>
      <dd>{formatDateTime(task.lastCompleted, 'Not recorded')}</dd>
      {errors.length > 0 && (
        <>
          <dt className="text-port-text-muted">Errors</dt>
          <dd>
            {errors.map(({ category, count, notCounted }) => (
              <span key={category} className="mr-3 inline-block">
                {category} × {count}{notCounted > 0 && ` (${notCounted} outage, not counted)`}
              </span>
            ))}
          </dd>
        </>
      )}
      {lastFailure && (
        <>
          <dt className="text-port-text-muted">Last failure</dt>
          <dd className="break-words">
            {[formatDateTime(lastFailure.at, ''), lastFailure.provider, lastFailure.model].filter(Boolean).join(' · ')}
            {lastFailure.message && <div className="text-port-text">{lastFailure.message}</div>}
          </dd>
        </>
      )}
    </dl>
  );
}

export default function LearningTaskTable({ tasks, resettingType, onResetTaskType }) {
  const [showOlder, setShowOlder] = useState(false);
  const [openType, setOpenType] = useState(null);

  const cutoff = Date.now() - RECENT_MS;
  const sorted = [...tasks].sort((a, b) => a.taskType.localeCompare(b.taskType));
  // A type with no dated run counts as older.
  const recent = sorted.filter(task => Date.parse(task.lastCompleted) >= cutoff);
  const olderCount = sorted.length - recent.length;
  const rows = showOlder ? sorted : recent;

  return (
    <div className="@container bg-port-card border border-port-border rounded-lg overflow-x-auto">
      <table className="w-full text-xs">
        <caption className="sr-only">Run statistics by task type</caption>
        <thead className="bg-port-bg text-port-text-muted">
          <tr>
            <th scope="col" className="text-left px-2 py-1 font-medium">Task type</th>
            <th scope="col" className="text-right px-2 py-1 font-medium">Runs</th>
            <th scope="col" className="text-right px-2 py-1 font-medium">Recent success</th>
            <th scope="col" className={`text-right px-2 py-1 font-medium ${WIDE_ONLY}`}>Avg</th>
            <th scope="col" className={`text-right px-2 py-1 font-medium ${WIDE_ONLY}`} title="Longest successful run">Longest</th>
            <th scope="col" className={`text-left px-2 py-1 font-medium ${WIDE_ONLY}`}>Last failure</th>
            <th scope="col" className="px-2 py-1"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((task) => {
            const open = openType === task.taskType;
            const resetting = resettingType === task.taskType;
            return (
              <Fragment key={task.taskType}>
                <tr className="border-t border-port-border">
                  <th scope="row" className="px-2 py-0 text-left font-normal">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setOpenType(open ? null : task.taskType)}
                      className="inline-flex items-center gap-1 text-left text-port-text break-all min-h-6 pointer-coarse:min-h-11"
                    >
                      {open ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
                      {task.taskType}
                    </button>
                  </th>
                  <td className="px-2 py-0 text-right text-port-text-muted">{task.completed}</td>
                  <td className="px-2 py-0 text-right whitespace-nowrap">
                    <span className={`font-mono ${getSuccessRateColor(task.successRate)}`}>{task.successRate}%</span>
                    <span className="ml-1 text-port-text-muted">of {runsLabel(task)}</span>
                  </td>
                  <td className={`px-2 py-0 text-right text-port-text-muted whitespace-nowrap ${WIDE_ONLY}`}>{duration(task.avgDurationMs)}</td>
                  <td className={`px-2 py-0 text-right text-port-text-muted whitespace-nowrap ${WIDE_ONLY}`}>{duration(task.maxDurationMs)}</td>
                  <td className={`px-2 py-0 text-port-text-muted ${WIDE_ONLY}`} title={task.lastFailure?.message || undefined}>{lastFailureLabel(task)}</td>
                  <td className="px-2 py-0 text-right">
                    <button
                      type="button"
                      onClick={() => onResetTaskType(task.taskType)}
                      disabled={resetting}
                      className="inline-flex items-center gap-1 px-2 min-h-6 pointer-coarse:min-h-11 text-port-accent hover:bg-port-accent/20 rounded transition-colors disabled:opacity-50"
                      title="Clear historical learning metrics; scheduling is unchanged"
                      aria-label={`Reset ${task.taskType}`}
                    >
                      <RotateCcw size={12} className={resetting ? 'animate-spin' : ''} />
                      Reset
                    </button>
                  </td>
                </tr>
                {open && (
                  <tr className="bg-port-bg/50">
                    <td colSpan={7} className="px-3 py-2"><TaskDetails task={task} /></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
          {rows.length === 0 && (
            <tr className="border-t border-port-border">
              <td colSpan={7} className="px-2 py-2 text-center text-port-text-muted">No task type has run in the last 30 days.</td>
            </tr>
          )}
        </tbody>
      </table>
      {olderCount > 0 && (
        <button
          type="button"
          aria-expanded={showOlder}
          onClick={() => setShowOlder(value => !value)}
          className="w-full border-t border-port-border px-2 py-1 min-h-7 pointer-coarse:min-h-11 text-xs text-port-accent hover:bg-port-border/40"
        >
          {showOlder ? 'Hide older' : `Show older (${olderCount})`}
        </button>
      )}
    </div>
  );
}
