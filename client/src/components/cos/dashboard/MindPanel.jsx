import { useCallback, useEffect, useRef, useState } from 'react';
import { Brain } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { getPersistentMind } from '../../../services/apiAgents.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { useTimeTick } from '../../../hooks/useTimeTick.js';
import { timeAgo } from '../../../utils/formatters';
import { eventLabel, eventText } from '../tabs/MindPanelParts.jsx';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

// What the mind thought, said and remembered. Wake, model and turn bookkeeping
// stays on the Mind tab's activity view.
const SHOWN_KINDS = new Set([
  'mind.thought', 'mind.working-note', 'mind.reply', 'mind.message.accepted',
  'mind.memory.created', 'mind.memory.promoted', 'mind.memory.failed', 'mind.failed', 'mind.paused',
]);
const READ_LIMIT = 80;
// The latest few; the card keeps its natural height and Open Mind has the rest.
const SHOWN_LIMIT = 6;
const KIND_TONE = {
  'mind.reply': 'text-port-accent',
  'mind.message.accepted': 'text-port-accent-2-text',
  'mind.memory.created': 'text-port-success',
  'mind.memory.promoted': 'text-port-success',
  'mind.memory.failed': 'text-port-error',
  'mind.failed': 'text-port-error',
  'mind.paused': 'text-port-warning',
};
const STATUS_TONE = { running: 'active', thinking: 'active', paused: 'warn', failed: 'error' };

const shownEvents = (events) => [...new Map(events
  .filter(event => SHOWN_KINDS.has(event.kind) && eventText(event))
  .map(event => [event.eventId, event])).values()]
  .sort((a, b) => b.sequence - a.sequence)
  .slice(0, SHOWN_LIMIT);

/**
 * The persistent mind's recent trajectory, newest first: one tail read, then
 * `cos:mind:event` pushes, re-read on reconnect or when the tab is shown again.
 */
export default function MindPanel() {
  useTimeTick(60_000);
  const [events, setEvents] = useState(null);
  const [state, setState] = useState(null);
  const [name, setName] = useState(null);
  const [error, setError] = useState(null);
  const readSeq = useRef(0);
  const statusPushes = useRef(0);

  // Pushes that land while a read is in flight are newer than its answer: the
  // read keeps pushed events past its own newest sequence, and yields the
  // status to a push that arrived after it started.
  const load = useCallback(() => {
    const seq = ++readSeq.current;
    const pushesAtStart = statusPushes.current;
    getPersistentMind({ limit: READ_LIMIT }, { silent: true }).then(response => {
      if (seq !== readSeq.current) return;
      const read = response.events || [];
      const newestRead = read.reduce((max, event) => Math.max(max, event.sequence ?? -Infinity), -Infinity);
      setEvents(previous => shownEvents([...read, ...(previous || []).filter(event => event.sequence > newestRead)]));
      if (statusPushes.current === pushesAtStart) setState(response.state || null);
      setName(response.identity?.name || null);
      setError(null);
    }).catch(err => {
      if (seq === readSeq.current) setError(err);
    });
  }, []);

  useEffect(() => {
    load();
    return () => { readSeq.current += 1; };
  }, [load]);

  useSocketEvent('cos:mind:event', (event) => {
    if (!event?.eventId || !SHOWN_KINDS.has(event.kind)) return;
    setEvents(previous => shownEvents([event, ...(previous || [])]));
  }, { reconcile: load });
  useSocketEvent('cos:mind:status', (next) => {
    if (typeof next?.status !== 'string') return;
    statusPushes.current += 1;
    setState(next);
  });

  const status = state?.status;
  return (
    <DashboardPanel
      id="mind"
      code="M5"
      title={name ? `Mind · ${name}` : 'Persistent mind'}
      icon={Brain}
      meta={status}
      state={STATUS_TONE[status] || 'idle'}
      to="/cos/mind"
      toLabel="Open Mind"
    >
      {error && <ListLoadError what="the persistent mind" error={error} onRetry={load} className="m-2" />}
      {events === null && !error && <PanelEmpty>Loading the mind…</PanelEmpty>}
      {events?.length === 0 && (
        <PanelEmpty>{state?.enabled === false ? 'The persistent mind is off. Turn it on from the Mind tab.' : 'No thoughts recorded yet.'}</PanelEmpty>
      )}
      {events?.length > 0 && (
        <ol className="divide-y divide-port-border/60">
          {events.map(event => (
            <li key={event.eventId} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-3 py-2">
              <time dateTime={event.at} className="pt-0.5 font-mono text-[11px] tabular-nums text-port-text-muted">{timeAgo(event.at, '')}</time>
              <div className="min-w-0">
                <span className={`block font-mono text-[10px] uppercase tracking-[0.12em] ${KIND_TONE[event.kind] || 'text-port-warning'}`}>
                  {event.kind === 'mind.message.accepted' ? 'You' : eventLabel(event.kind)}
                </span>
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm text-port-text">{eventText(event)}</p>
              </div>
            </li>
          ))}
        </ol>
      )}
    </DashboardPanel>
  );
}
