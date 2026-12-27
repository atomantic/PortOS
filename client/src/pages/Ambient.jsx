import ProgressBar from '../components/ui/ProgressBar.jsx';
import ListLoadError from '../components/ui/ListLoadError';
import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from '../lib/router/index.js';
import { ArrowLeft, Maximize, Minimize } from '../components/icons';
import { getDeathClock } from '../services/apiMeatspace.js';
import { getCosQuickSummary, getCosGoalProgressSummary } from '../services/apiAgents.js';
import { getCalendarEvents } from '../services/apiCalendar.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { useSocket } from '../hooks/useSocket';
import { formatClockTime, formatCount, formatDateFull, formatTimeOfDay } from '../lib/formatters';
import DeathClockCountdown from '../components/DeathClockCountdown';
import { shouldIgnoreGlobalKey } from '../lib/a11yKeyboard';
import { allDayCalendarDate } from '../components/calendar/calendarUtils';
import { isGoogleEvent } from '../lib/aiPrivate';

const CALENDAR_EVENTS = ['calendar:sync:completed', 'calendar:changed'];
const DEATH_CLOCK_EVENTS = ['meatspace:death-clock:changed'];
const GOAL_EVENTS = ['cos:goals:changed'];
const SUMMARY_EVENTS = ['cos:status', 'cos:status:paused', 'cos:status:resumed', 'cos:agent:spawned', 'cos:agent:updated', 'cos:agent:completed'];
const IDLE_DELAY = 3000;

const goalColorClass = (rate) =>
  rate >= 80 ? 'text-port-success' : rate >= 50 ? 'text-port-warning' : 'text-port-error';

// Fullscreen can be refused (no user gesture, iframe policy, unsupported
// browser); the button state follows `fullscreenchange`, so a rejection
// needs no recovery beyond not surfacing as an unhandled rejection.
function toggleFullscreen() {
  const request = document.fullscreenElement
    ? document.exitFullscreen?.()
    : document.documentElement.requestFullscreen?.();
  request?.catch(() => {});
}

export default function Ambient() {
  const navigate = useNavigate();
  const [time, setTime] = useState(new Date());
  const [idle, setIdle] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const idleTimer = useRef(null);

  const socket = useSocket();
  const day = time.toDateString();
  // A tab may resume after midnight before its next clock tick. Reads record
  // their own day so the tick cannot duplicate reconnect/tab-show reconciliation.
  const reconciledDays = useRef({ deathClock: day, summary: day, calendar: day });
  const { data: deathData, refetch: refreshDeathClock } = useSocketResource(() => {
    reconciledDays.current.deathClock = new Date().toDateString();
    return getDeathClock();
  }, {
    events: DEATH_CLOCK_EVENTS
  });
  const { data: cosSummary, error: summaryError, loading: summaryLoading, refetch: refreshSummary } = useSocketResource(() => {
    reconciledDays.current.summary = new Date().toDateString();
    return getCosQuickSummary({ silent: true });
  }, {
    namespace: 'cos', events: SUMMARY_EVENTS
  });
  const { data: goals, error: goalsError, loading: goalsLoading, refetch: refreshGoals } = useSocketResource(() => getCosGoalProgressSummary({ silent: true }), {
    namespace: 'cos', events: GOAL_EVENTS
  });
  const { data: calendarEvents, error: calendarError, loading: calendarLoading, refetch: refreshCalendar } = useSocketResource(async () => {
    const now = new Date();
    reconciledDays.current.calendar = now.toDateString();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    // The events query treats its end as inclusive. The next local midnight is
    // the exclusive end of today, and an all-day event for tomorrow starts at
    // that exact instant — asking for it would put tomorrow's all-day on today.
    const params = {
      startDate: dayStart.toISOString(),
      endDate: new Date(nextMidnight.getTime() - 1).toISOString(),
      limit: 200
    };
    const events = [];
    let page;
    do {
      page = await getCalendarEvents({ ...params, offset: events.length }, { silent: true });
      events.push(...page.events);
    } while (page.events.length && events.length < page.total);
    return events;
  }, { events: CALENDAR_EVENTS });

  useEffect(() => {
    if (document.visibilityState === 'hidden') return;
    if (reconciledDays.current.deathClock !== day) refreshDeathClock();
    if (reconciledDays.current.summary !== day) refreshSummary();
    if (reconciledDays.current.calendar !== day) refreshCalendar();
  }, [day, refreshDeathClock, refreshSummary, refreshCalendar]);

  useEffect(() => {
    // biome-ignore lint/plugin/lint-no-view-interval: Wall clock; no I/O.
    const interval = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e) => {
      // Escape also leaves fullscreen (browser-handled); only a bare Escape exits the page.
      if (e.key === 'Escape' && !e.defaultPrevented && !document.fullscreenElement) navigate('/');
      if ((e.key === 'f' || e.key === 'F') && !shouldIgnoreGlobalKey(e)) toggleFullscreen();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [navigate]);

  useEffect(() => {
    const resetIdle = () => {
      setIdle(false);
      if (idleTimer.current) clearTimeout(idleTimer.current);
      idleTimer.current = setTimeout(() => setIdle(true), IDLE_DELAY);
    };
    window.addEventListener('mousemove', resetIdle);
    window.addEventListener('touchstart', resetIdle);
    window.addEventListener('keydown', resetIdle);
    window.addEventListener('focusin', resetIdle);
    idleTimer.current = setTimeout(() => setIdle(true), IDLE_DELAY);
    return () => {
      window.removeEventListener('mousemove', resetIdle);
      window.removeEventListener('touchstart', resetIdle);
      window.removeEventListener('keydown', resetIdle);
      window.removeEventListener('focusin', resetIdle);
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, []);

  useEffect(() => {
    const handleChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', handleChange);
    return () => document.removeEventListener('fullscreenchange', handleChange);
  }, []);

  const today = useMemo(() => cosSummary?.today || {}, [cosSummary]);

  const upcomingEvents = useMemo(() => {
    const events = Array.isArray(calendarEvents) ? calendarEvents : [];
    return events
      .filter(e => {
        const raw = e.endTime || e.end || e.startTime || e.start;
        const at = (e.isAllDay ?? e.allDay) ? allDayCalendarDate(raw) : new Date(raw);
        return at >= time;
      })
      .slice(0, 6);
  }, [calendarEvents, time]);

  return (
    // Ambient mode is a full-screen always-on display for a dim room, so it
    // stays black rather than following the theme — every layer below is white
    // text on black, and a day theme's light surface would leave it unreadable.
    <div className={`always-dark ambient-status-colors fixed inset-0 bg-black text-white z-[9999] overflow-hidden flex flex-col ${idle ? 'cursor-none' : ''}`}>
      <h1 className="sr-only">PortOS Ambient</h1>
      <header className={`absolute top-4 left-4 right-4 flex justify-between items-center z-10 transition-opacity duration-500 ${
        idle ? 'opacity-0 pointer-events-none focus-within:opacity-100 focus-within:pointer-events-auto' : 'opacity-100'
      }`}>
        <button
          onClick={() => navigate('/')}
          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors text-sm text-gray-400 hover:text-white min-h-[40px]"
        >
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Exit</span>
        </button>
        <div className="flex items-center gap-2">
          <span className="text-xs text-gray-400">ESC to exit &middot; F for fullscreen</span>
          <button
            onClick={toggleFullscreen}
            aria-label="Fullscreen"
            aria-pressed={isFullscreen}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors text-gray-400 hover:text-white min-h-[40px] min-w-[40px] flex items-center justify-center"
          >
            {isFullscreen ? <Minimize size={16} aria-hidden="true" /> : <Maximize size={16} aria-hidden="true" />}
          </button>
        </div>
      </header>

      <main id="main-content" className="flex-1 overflow-y-auto min-h-0 overscroll-contain">
        <div className="min-h-full flex flex-col items-center justify-center p-8 gap-8">
        <div className="text-center">
          <div className="text-7xl sm:text-8xl md:text-9xl font-mono font-light tracking-wider text-white tabular-nums">
            {formatClockTime(time)}
          </div>
          <div className="text-lg sm:text-xl text-gray-400 mt-2 tracking-wide">
            {formatDateFull(time)}
          </div>
        </div>

        {deathData?.deathDate && (
          <div className="text-center">
            <DeathClockCountdown
              deathDate={deathData.deathDate}
              size="lg"
              align="center"
              separatorClassName="text-gray-400"
            />
            {deathData.percentComplete != null && (
              <div className="text-xs text-gray-400 mt-1">
                {deathData.percentComplete}% of est. lifespan elapsed
              </div>
            )}
          </div>
        )}

        <div className="w-full max-w-5xl grid grid-cols-1 md:grid-cols-3 gap-6 mt-4">
          <AmbientPanel title="Today" count={calendarEvents ? upcomingEvents.length : '—'}>
            {calendarError && (
              <div role="alert" className="text-sm text-port-error mb-2">
                Calendar unavailable; last loaded events may be stale.{' '}
                <button onClick={refreshCalendar} className="underline">Retry calendar</button>
              </div>
            )}
            {upcomingEvents.length === 0 ? (
              !calendarError && <div role="status" className="text-gray-400 text-sm">{calendarLoading ? 'Loading events…' : 'No upcoming events'}</div>
            ) : (
              <div className="space-y-2">
                {upcomingEvents.map((event, i) => (
                  <div key={event.id || i} data-ai-private={isGoogleEvent(event) || undefined} className="flex items-start gap-3">
                    <div
                      className="w-1 h-6 rounded-full shrink-0 mt-0.5"
                      style={{ backgroundColor: event.color || 'rgb(var(--port-accent))' }}
                    />
                    <div className="min-w-0">
                      <div className="text-sm text-gray-300 truncate">{event.summary || event.title}</div>
                      <div className="text-xs text-gray-400">
                        {(event.isAllDay ?? event.allDay) ? 'All day' : `${formatTimeOfDay(event.startTime || event.start)} – ${formatTimeOfDay(event.endTime || event.end)}`}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </AmbientPanel>

          <AmbientPanel title="Goals" count={goals ? goals.goals?.length ?? 0 : '—'}>
            {goalsError && <ListLoadError what="goals" onRetry={refreshGoals} className="mb-2" />}
            {!goals?.goals?.length ? (
              !goalsError && <div role="status" className="text-gray-400 text-sm">{goalsLoading ? 'Loading goals…' : 'No active goals'}</div>
            ) : (
              <div className="space-y-3">
                {goals.goals.slice(0, 5).map((goal) => (
                  <div key={goal.name}>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm text-gray-400 truncate">{goal.icon} {goal.name}</span>
                      {goal.successRate !== null && (
                        <span className={`text-xs tabular-nums ${goalColorClass(goal.successRate)}`}>
                          {goal.successRate}%
                        </span>
                      )}
                    </div>
                    {goal.successRate != null && (
                      <ProgressBar
                        percent={goal.successRate}
                        label={`${goal.name} success rate`}
                        role="meter"
                        valueText={`${goal.successRate}%`}
                        tone={goal.successRate >= 80 ? 'success' : goal.successRate >= 50 ? 'warning' : 'error'}
                        track="borderMuted"
                        duration={1000}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </AmbientPanel>

          <AmbientPanel title="Agent Activity">
            {summaryError && <ListLoadError what="agent activity" onRetry={refreshSummary} className="mb-2" />}
            {summaryLoading && <div className="text-gray-400 text-sm">Loading agent activity…</div>}
            <div className="grid grid-cols-3 gap-3">
              <AmbientStat label="Running" value={cosSummary ? today.running ?? 0 : null} color={today.running > 0 ? 'rgb(var(--port-accent))' : null} />
              <AmbientStat label="Completed" value={cosSummary ? today.completed ?? 0 : null} color={today.completed > 0 ? 'rgb(var(--port-success))' : null} />
              <AmbientStat label="Failed" value={cosSummary ? today.failed ?? 0 : null} color={today.failed > 0 ? 'rgb(var(--port-error))' : null} />
            </div>
            {cosSummary?.status?.running && (
              <div className="mt-3 flex items-center gap-2">
                <div aria-hidden="true" className="w-2 h-2 rounded-full bg-port-accent animate-pulse" />
                <span className="text-xs text-gray-400">Chief of Staff is active</span>
              </div>
            )}
          </AmbientPanel>
        </div>
        </div>
      </main>

      <footer className={`px-6 py-3 flex justify-between items-center text-xs text-gray-400 transition-opacity duration-500 ${
        idle ? 'opacity-70' : 'opacity-100'
      }`}>
        <span>PortOS Ambient</span>
        <span role="status" className="flex items-center gap-2">
          <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${socket.connected ? 'bg-port-success' : 'bg-gray-700'}`} />
          {socket.connected ? 'System Online' : 'Connecting...'}
        </span>
      </footer>
    </div>
  );
}

function AmbientPanel({ title, count, children }) {
  return (
    <div className="bg-white/[0.02] border border-white/[0.04] rounded-2xl p-5">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">{title}</h2>
        {(count === '—' || count > 0) && (
          <span className="text-xs text-gray-400 tabular-nums">{formatCount(count)}</span>
        )}
      </div>
      {children}
    </div>
  );
}

function AmbientStat({ label, value, color }) {
  return (
    <div className="text-center">
      <div className="text-2xl font-light tabular-nums" style={{ color: color || '#9ca3af' }}>
        {formatCount(value)}
      </div>
      <div className="text-[10px] text-gray-400 uppercase tracking-wider">{label}</div>
    </div>
  );
}
