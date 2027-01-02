import { memo, useId, useState } from 'react';
import { ChevronDown, Clock } from '../../icons';
import {
  formatMindTurnRuntime,
  mindModelProgressLabel,
  mindTurnActivityRuntimeMs,
} from '../../../lib/mindTurnProgress.js';
import { formatDateTime } from '../../../lib/formatters.js';
import { eventLabel, eventText, useLiveTurnProgress } from './MindPanelParts.jsx';

const ACTIVITY_LABELS = {
  'mind.wake': 'Preparing context',
  'mind.model.request': 'Context ready',
  'mind.model.result': 'Processing the final response',
  'mind.turn.completed': 'Turn completed',
};

function activityText(event) {
  if (event.kind === 'mind.turn.completed' && event.data?.summaryText) return event.data.summaryText;
  if (event.kind === 'mind.model.progress') return mindModelProgressLabel(event.data);
  return ACTIVITY_LABELS[event.kind] || eventText(event) || eventLabel(event.kind);
}

function MindTurnActivity({
  activity,
  settledEvent = null,
  progress,
  sampleReceivedAt = null,
  selectedEventId,
  onSelect,
  resendPayload = null,
  onResend = null,
}) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(null);
  const liveProgress = useLiveTurnProgress(progress, sampleReceivedAt);
  const active = liveProgress?.busy === true;
  const open = expanded ?? active;
  const first = activity[0];
  const latest = activity.at(-1);
  const terminalEvent = settledEvent || activity.findLast((entry) => entry.kind === 'mind.failed' || entry.kind === 'mind.paused') || null;
  const requiresResubmission = terminalEvent?.data?.requiresResubmission === true;
  const noteCount = activity.filter(({ kind }) => kind === 'mind.thought' || kind === 'mind.working-note').length;
  const runtimeMs = mindTurnActivityRuntimeMs(activity, { progress: liveProgress, settledEvent });
  const runtimeLabel = formatMindTurnRuntime(runtimeMs, { active });
  // A turn orphaned by a restart has no measurable runtime: show a dash, not a span that includes downtime.
  const runtimeUnknown = !active && runtimeLabel === null && terminalEvent?.data?.elapsedUnknown === true;
  const summary = active
    ? liveProgress.phase === 'stalled' ? 'Stalled, checking…' : liveProgress.stage || 'Preparing context'
    : latest.kind === 'mind.turn.completed' && latest.data?.summaryText
      ? latest.data.summaryText : ACTIVITY_LABELS[latest.kind] || eventLabel(latest.kind);
  return (
    <li className="rounded-xl border border-port-border bg-port-bg/60 text-xs text-port-text-muted">
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setExpanded(!open)}
        className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2.5 text-left hover:text-port-text">
        <ChevronDown size={14} className={open ? '' : '-rotate-90'} aria-hidden="true" />
        <span className="font-medium text-port-text">{active ? 'Live turn activity' : 'Turn activity'}</span>
        <span className="min-w-0 break-words">{summary}</span>
        {noteCount > 0 && <span>{noteCount} {noteCount === 1 ? 'working note' : 'working notes'}</span>}
        <span className="ml-auto flex flex-wrap items-center gap-x-2">
          {runtimeLabel && (
            <span
              data-testid="mind-turn-runtime"
              title={active ? `Running for ${runtimeLabel}` : `Ran for ${runtimeLabel}`}
              className="inline-flex items-center gap-1 whitespace-nowrap font-mono tabular-nums text-port-text"
            >
              <Clock size={12} aria-hidden="true" className="shrink-0" />
              <span>{runtimeLabel}</span>
            </span>
          )}
          {runtimeUnknown && (
            <span data-testid="mind-turn-runtime-unknown" title="Runtime unknown: the turn was interrupted by a restart" className="inline-flex items-center gap-1 whitespace-nowrap font-mono text-port-text">
              <Clock size={12} aria-hidden="true" className="shrink-0" />
              <span>{'\u2014'}</span>
            </span>
          )}
          <time dateTime={first.at}>{formatDateTime(first.at)}</time>
        </span>
      </button>
      {requiresResubmission && onResend && (
        <div data-testid="mind-resend-notice" className="flex flex-wrap items-center justify-between gap-2 border-t border-port-warning/40 bg-port-warning/10 px-3 py-2 text-xs text-port-warning">
          <span>Not sent. The Mind will not retry this on its own.</span>
          <button
            type="button"
            onClick={() => onResend(resendPayload || { text: '', images: [] })}
            className="inline-flex min-h-[32px] items-center rounded border border-port-warning/60 px-2.5 py-1 font-medium text-port-warning hover:bg-port-warning/20"
          >
            Resend
          </button>
        </div>
      )}
      <div id={panelId} hidden={!open} className="border-t border-port-border px-3 py-2">
        {open && (
          <>
            {active && liveProgress.detail && <p className="mb-1">{liveProgress.detail}</p>}
            <ol className="space-y-0.5">
              {activity.map((entry) => (
                <li key={entry.eventId}>
                  {entry.kind === 'mind.model.progress' ? (
                    <span className="block px-2 py-1.5">{activityText(entry)}</span>
                  ) : <button type="button" aria-current={entry.eventId === selectedEventId ? 'true' : undefined}
                    title={formatDateTime(entry.at)}
                    onClick={() => onSelect(entry.eventId)}
                    className="block w-full whitespace-pre-wrap break-words rounded-md px-2 py-1.5 text-left hover:bg-port-border/30 aria-[current=true]:ring-1 aria-[current=true]:ring-port-accent">
                    {['mind.thought', 'mind.working-note'].includes(entry.kind) && <span className="mr-2 font-medium text-port-text">Working note</span>}
                    {activityText(entry)}
                  </button>}
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </li>
  );
}

export default memo(MindTurnActivity);
