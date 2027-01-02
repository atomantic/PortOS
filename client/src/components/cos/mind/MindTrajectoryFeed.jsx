import { Suspense, useMemo, useState } from 'react';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { MessageCircle } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { ConversationItem, MindTurnIndicator, safeMessageImages } from '../tabs/MindPanelParts.jsx';
import MindTurnActivity from '../tabs/MindTurnActivity.jsx';
import { activeMindShellSessionId } from '../../../lib/mindTurnProgress.js';

// Defers @xterm/xterm until a live TUI shell session is attached.
const MindLiveShell = lazyWithReload(() => import('../tabs/MindLiveShell.jsx'));

// Bookkeeping the conversation does not need. `mind.summary` is the rollup that
// compacts older trajectory into context — it recaps the mind's own history, so
// rendering it as a bubble makes every wake open with a wall of recap. It stays
// reachable through the Activity toggle and the event detail panel.
const ACTIVITY_KINDS = new Set(['mind.summary', 'mind.model.result', 'mind.turn.completed', 'mind.model.request', 'mind.wake', 'mind.maintainer.reservation']);
const TURN_ACTIVITY_KINDS = new Set([
  'mind.wake', 'mind.model.request', 'mind.model.progress', 'mind.model.call',
  'mind.working-note', 'mind.thought', 'mind.capability.request', 'mind.capability.result',
  'mind.memory.created', 'mind.memory.failed', 'mind.model.result', 'mind.turn.completed', 'mind.failed',
]);

export const buildResendPayloadsByTurn = (events) => {
  const byTurn = new Map();
  const byMessageId = new Map();
  const wakeByTurn = new Map();
  const priorAcceptedByTurn = new Map();
  const seenTurnIds = new Set();
  const activityTurnIds = new Set();
  let lastAccepted = null;

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (!event) continue;
    if (event.turnId && !seenTurnIds.has(event.turnId)) {
      seenTurnIds.add(event.turnId);
      if (lastAccepted) priorAcceptedByTurn.set(event.turnId, lastAccepted);
    }
    if (event.turnId && TURN_ACTIVITY_KINDS.has(event.kind)) {
      activityTurnIds.add(event.turnId);
      if (event.kind === 'mind.wake' && !wakeByTurn.has(event.turnId)) {
        wakeByTurn.set(event.turnId, event);
      }
    }
    if (event.kind === 'mind.message.accepted') {
      if (event.turnId && !byTurn.has(event.turnId)) byTurn.set(event.turnId, event);
      const messageId = event.data?.messageId;
      if (!byMessageId.has(messageId)) byMessageId.set(messageId, { index: i, event });
      lastAccepted = event;
    }
  }

  const payloads = new Map();
  for (const turnId of activityTurnIds) {
    const byTurnEvent = byTurn.get(turnId) || null;
    let byWakeEvent = null;
    if (!byTurnEvent) {
      const wake = wakeByTurn.get(turnId);
      const messageIds = wake?.data?.messageIds;
      if (Array.isArray(messageIds)) {
        let earliest = null;
        for (const messageId of messageIds) {
          const match = byMessageId.get(messageId);
          if (match && (earliest === null || match.index < earliest.index)) {
            earliest = match;
          }
        }
        byWakeEvent = earliest?.event || null;
      }
    }
    const source = byTurnEvent || byWakeEvent || priorAcceptedByTurn.get(turnId) || null;
    if (!source) {
      payloads.set(turnId, null);
    } else {
      const text = typeof source.data?.displayText === 'string' ? source.data.displayText : '';
      payloads.set(turnId, { text, images: safeMessageImages(source) });
    }
  }
  return payloads;
};

const buildConversationItems = (events, showActivity, resendPayloadsByTurn) => {
  const activityByTurn = new Map();
  const items = [];
  for (const event of events) {
    if (event.turnId && TURN_ACTIVITY_KINDS.has(event.kind)) {
      if (!activityByTurn.has(event.turnId)) {
        const item = {
          event,
          activity: [],
          settledEvent: null,
          resendPayload: resendPayloadsByTurn?.get(event.turnId) ?? null,
        };
        activityByTurn.set(event.turnId, item);
        items.push(item);
      }
      activityByTurn.get(event.turnId).activity.push(event);
    } else {
      if (event.turnId && event.kind === 'mind.paused' && activityByTurn.has(event.turnId)) {
        activityByTurn.get(event.turnId).settledEvent = event;
      }
      if (showActivity || !ACTIVITY_KINDS.has(event.kind)) {
        items.push({ event });
      }
    }
  }
  return items;
};

export default function MindTrajectoryFeed({
  turnProgress,
  sampleReceivedAt = null,
  activeTurnId,
  messageListRef,
  loading,
  events,
  loadError,
  selectedEventId,
  selectEvent,
  onResend,
  children,
}) {
  const [showActivity, setShowActivity] = useState(false);
  const resendPayloadsByTurn = useMemo(() => buildResendPayloadsByTurn(events || []), [events]);
  const conversationItems = useMemo(
    () => buildConversationItems(events || [], showActivity, resendPayloadsByTurn),
    [events, showActivity, resendPayloadsByTurn],
  );
  const liveShellSessionId = useMemo(
    () => activeMindShellSessionId(events, activeTurnId),
    [events, activeTurnId],
  );
  return (
    <section data-testid="mind-chat" aria-label="Persistent mind chat" className="flex min-w-0 h-[68dvh] min-h-[30rem] flex-col overflow-hidden rounded-[1.5rem] border border-port-border bg-port-card shadow-lg shadow-black/10 sm:min-h-[34rem] cos-wide:h-auto cos-wide:flex-1 pointer-fine:cos-wide:min-h-0">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-port-border bg-port-card/95 px-3 py-2.5 sm:px-4">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-port-text"><span className="shrink-0">Conversation</span> <MindTurnIndicator progress={turnProgress} sampleReceivedAt={sampleReceivedAt} /></h3>
        <label htmlFor="mind-show-activity" title="Show standalone system events and context recaps" className="flex shrink-0 items-center gap-2 rounded-full border border-port-border px-2.5 py-1.5 text-[11px] text-port-text-muted">
          <input id="mind-show-activity" type="checkbox" checked={showActivity} onChange={(event) => setShowActivity(event.target.checked)} className="accent-port-accent" /> Extra history
        </label>
      </header>

      <div ref={messageListRef} data-scroll-restore="off" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-5 sm:px-5" role="log" aria-label="Persistent mind conversation" aria-live="polite" aria-relevant="additions">
        {loading && events === null ? (
          <div className="flex h-full items-center justify-center"><BrailleSpinner text="Loading mind history" /></div>
        ) : conversationItems.length === 0 && !loadError ? (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <span className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-port-accent/10 text-port-accent"><MessageCircle size={26} aria-hidden="true" /></span>
            <p className="text-sm font-medium text-port-text">Start the conversation</p>
            <p className="mt-1 max-w-sm text-xs text-port-text-muted">Send a message below. This thread stays on this machine and carries forward across wakes.</p>
          </div>
        ) : (
          <ol className="space-y-3">
            {conversationItems.map(({ event, activity, settledEvent, resendPayload }) => activity ? (
              <MindTurnActivity
                key={`activity:${event.turnId}`}
                activity={activity}
                settledEvent={settledEvent}
                progress={event.turnId === activeTurnId ? turnProgress : null}
                sampleReceivedAt={event.turnId === activeTurnId ? sampleReceivedAt : null}
                selectedEventId={selectedEventId}
                onSelect={selectEvent}
                resendPayload={onResend ? resendPayload : null}
                onResend={onResend}
              />
            ) : (
              <ConversationItem key={event.eventId} event={event} selectedEventId={selectedEventId} onSelect={selectEvent} />
            ))}
          </ol>
        )}
      </div>

      {liveShellSessionId && (
        <Suspense fallback={<BrailleSpinner text="Loading shell…" />}>
          <MindLiveShell key={liveShellSessionId} sessionId={liveShellSessionId} />
        </Suspense>
      )}

      {children}
    </section>
  );
}
