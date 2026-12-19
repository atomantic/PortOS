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

const buildConversationItems = (events, showActivity) => {
  const activityByTurn = new Map();
  const items = [];
  for (const event of events) {
    if (event.turnId && TURN_ACTIVITY_KINDS.has(event.kind)) {
      if (!activityByTurn.has(event.turnId)) {
        const item = { event, activity: [], settledEvent: null };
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

const findResendPayload = (events, turnId, activity) => {
  const byTurn = events.find((e) => e.turnId === turnId && e.kind === 'mind.message.accepted');
  const wake = activity.find((e) => e.kind === 'mind.wake');
  const wakeMessageIds = Array.isArray(wake?.data?.messageIds) ? new Set(wake.data.messageIds) : null;
  const byWake = wakeMessageIds
    ? events.find((e) => e.kind === 'mind.message.accepted' && wakeMessageIds.has(e.data?.messageId))
    : null;
  const source = byTurn || byWake || (() => {
    const firstTurnIdx = events.findIndex((e) => e.turnId === turnId);
    const limit = firstTurnIdx === -1 ? events.length : firstTurnIdx;
    for (let i = limit - 1; i >= 0; i -= 1) {
      if (events[i]?.kind === 'mind.message.accepted') return events[i];
    }
    return null;
  })();
  if (!source) return null;
  const text = typeof source.data?.displayText === 'string' ? source.data.displayText : '';
  return { text, images: safeMessageImages(source) };
};

export default function MindTrajectoryFeed({
  turnProgress,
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
  const conversationItems = useMemo(() => buildConversationItems(events || [], showActivity), [events, showActivity]);
  const liveShellSessionId = activeMindShellSessionId(events, activeTurnId);
  return (
    <section data-testid="mind-chat" aria-label="Persistent mind chat" className="flex min-w-0 h-[68dvh] min-h-[30rem] flex-col overflow-hidden rounded-[1.5rem] border border-port-border bg-port-card shadow-lg shadow-black/10 sm:min-h-[34rem] cos-wide:h-auto cos-wide:flex-1 pointer-fine:cos-wide:min-h-0">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-port-border bg-port-card/95 px-3 py-2.5 sm:px-4">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-port-text"><span className="shrink-0">Conversation</span> <MindTurnIndicator progress={turnProgress} /></h3>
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
            {conversationItems.map(({ event, activity, settledEvent }) => activity ? (
              <MindTurnActivity
                key={`activity:${event.turnId}`}
                activity={activity}
                settledEvent={settledEvent}
                progress={event.turnId === activeTurnId ? turnProgress : null}
                selectedEventId={selectedEventId}
                onSelect={selectEvent}
                resendPayload={onResend ? findResendPayload(events || [], event.turnId, activity) : null}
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
