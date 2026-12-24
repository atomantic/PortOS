import { CalendarDays, Unlink } from '../icons';
import ListLoadError from '../ui/ListLoadError';
import useSwapFocus from '../../hooks/useSwapFocus.js';

export default function GoalLinkedCalendars({
  goal, pendingActions, subcalendars, subcalendarsState, subcalendarsError, retrySubcalendars, selectedCalendar, setSelectedCalendar,
  calendarMatchPattern, setCalendarMatchPattern, handleLinkCalendar, handleUnlinkCalendar
}) {
  const groupRef = useSwapFocus(goal.linkedCalendars?.length ?? 0);
  return (
    <div ref={groupRef} role="group" aria-label="Linked calendars">
      <div className="flex items-center gap-1 mb-2">
        <CalendarDays className="w-3.5 h-3.5 text-gray-500" />
        <span className="text-xs font-medium text-gray-400">
          Calendars ({goal.linkedCalendars?.length || 0})
        </span>
      </div>
      {goal.linkedCalendars?.length > 0 && (
        <div className="space-y-1 mb-2">
          {goal.linkedCalendars.map(lc => (
            <div key={lc.subcalendarId} className="flex items-center gap-2 text-xs">
              <span className="text-gray-300 flex-1 truncate">{lc.subcalendarName}</span>
              {lc.matchPattern && (
                <span className="text-gray-600 truncate max-w-[80px]" title={`Pattern: ${lc.matchPattern}`}>
                  /{lc.matchPattern}/
                </span>
              )}
              <button
                onClick={() => handleUnlinkCalendar(lc.subcalendarId)}
                disabled={pendingActions.has(`unlink-calendar:${lc.subcalendarId}`)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-gray-600 hover:text-red-400 disabled:opacity-50"
                title="Unlink" aria-label={`Unlink ${lc.subcalendarName}`}
              >
                <Unlink className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {subcalendarsState === 'error' && (
        <ListLoadError what="calendars" error={subcalendarsError} onRetry={retrySubcalendars} />
      )}
      {subcalendarsState === 'loading' && <p className="text-xs text-gray-500">Loading calendars…</p>}
      {subcalendarsState === 'ready' && subcalendars.length === 0 && (
        <p className="text-xs text-gray-500">No calendars available to link.</p>
      )}
      {subcalendars.length > 0 && (
        <div className="space-y-1">
          <div className="flex gap-1">
            <select
              value={selectedCalendar}
              onChange={e => setSelectedCalendar(e.target.value)}
              aria-label="Calendar to link"
              className="flex-1 min-w-0 w-full truncate bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
            >
              <option value="">Link calendar...</option>
              {subcalendars
                .filter(sc => !goal.linkedCalendars?.some(lc => lc.subcalendarId === sc.calendarId))
                .map(sc => <option key={sc.calendarId} value={sc.calendarId}>{sc.name}</option>)}
            </select>
            <button
              onClick={handleLinkCalendar}
              disabled={!selectedCalendar || pendingActions.has('link-calendar')}
              className="port-studio-btn port-btn-tint shrink-0 px-2 py-1 text-xs rounded disabled:opacity-50"
            >
              Link
            </button>
          </div>
          {selectedCalendar && (
            <input
              type="text"
              value={calendarMatchPattern}
              onChange={e => setCalendarMatchPattern(e.target.value)}
              placeholder="Match pattern (optional)"
              aria-label="Calendar event match pattern"
              className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
            />
          )}
        </div>
      )}
    </div>
  );
}
