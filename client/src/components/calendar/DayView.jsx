import { useMemo, useRef } from 'react';
import { useCalendarWindowEvents } from '../../hooks/useCalendarWindowEvents';
import CalendarViewShell from './CalendarViewShell';
import CalendarTimeGrid from './CalendarTimeGrid';
import { buildSubcalendarColorMap, eventChipStyle, eventKey, eventOccursOnDay, calendarDateFromParam } from './calendarUtils';
import { PX_PER_HOUR, layoutEvents } from './calendarTimeGrid';
import { formatDateFull, localDateKey } from '../../lib/formatters';
import { useOpeningHour } from './useOpeningHour';
import { useThemeContext } from '../ThemeContext';
import useUrlParams from '../../hooks/useUrlParams';
import { useTimeTick } from '../../hooks/useTimeTick';
import { isGoogleEvent } from '../../lib/aiPrivate';

export default function DayView({ accounts }) {
  const [searchParams, updateParams] = useUrlParams();
  const dateParam = searchParams.get('date');
  const date = useMemo(() => calendarDateFromParam(dateParam), [dateParam]);
  const dateKey = localDateKey(date);
  const dayTriggerRef = useRef(null);
  const selectedDay = searchParams.get('day') === dateKey ? date : null;
  const { theme } = useThemeContext();

  const nextDay = new Date(date);
  nextDay.setDate(nextDay.getDate() + 1);
  const windowEvents = useCalendarWindowEvents(date.toISOString(), nextDay.toISOString());
  const { events, complete, error } = windowEvents;

  const navigate = (days) => {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    updateParams({ date: localDateKey(d), day: null, event: null });
  };

  const goToday = () => updateParams({ date: localDateKey(new Date()), day: null, event: null });
  const openEvent = event => updateParams({ date: dateKey, event: `${event.accountId}:${event.id}` });

  const allDayEvents = useMemo(() => events.filter(e => e.isAllDay && eventOccursOnDay(e, date)), [events, date]);
  const timedEvents = useMemo(() => events.filter(e => !e.isAllDay && eventOccursOnDay(e, date)), [events, date]);
  const layout = useMemo(() => layoutEvents(timedEvents, date), [timedEvents, date]);
  const eventsByDay = useMemo(() => [timedEvents], [timedEvents]);
  const layoutsByDay = useMemo(() => [layout], [layout]);
  const colorMap = useMemo(() => buildSubcalendarColorMap(accounts), [accounts]);
  const days = useMemo(() => [date], [date]);
  const gridRef = useOpeningHour({ rangeKey: dateKey, days, events, ready: complete || Boolean(error) });
  const selectedEventKey = searchParams.get('event');
  const selectedEvent = events.find((event) => `${event.accountId}:${event.id}` === selectedEventKey) || null;

  const now = new Date(useTimeTick());
  const todayStr = now.toDateString();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const nowTop = (nowMinutes / 60) * PX_PER_HOUR;

  return (
    <CalendarViewShell
      heading={formatDateFull(date)}
      prevLabel="Previous day"
      nextLabel="Next day"
      onPrev={() => navigate(-1)}
      onNext={() => navigate(1)}
      onToday={goToday}
      controls={
        <button
          type="button"
          onClick={e => {
            dayTriggerRef.current = e.currentTarget;
            updateParams({ date: dateKey, day: dateKey, event: null });
          }}
          className="min-h-[44px] min-w-[44px] px-3 py-2 rounded bg-port-card border border-port-border text-port-accent hover:bg-port-border"
        >
          View day events
        </button>
      }
      windowEvents={windowEvents}
      accounts={accounts}
      emptyMessage="Connect a calendar account to see your day."
      selectedDay={selectedDay}
      selectedEvent={selectedEvent}
      colorMap={colorMap}
      themeMode={theme?.mode}
      dayTriggerRef={dayTriggerRef}
      onSelectEvent={openEvent}
      onCloseDayEvents={() => updateParams({ day: null, event: null })}
      onCloseEvent={() => updateParams({ event: null })}
    >
      {/* All-day events */}
      {allDayEvents.length > 0 && (
        <div className="space-y-1">
          <span className="text-xs text-gray-500 uppercase">All Day</span>
          {allDayEvents.map(event => {
            const adColor = colorMap.get(event.subcalendarId) || null;
            return (
              <button
                type="button"
                data-ai-private={isGoogleEvent(event) || undefined}
                key={eventKey(event)}
                onClick={() => openEvent(event)}
                className="w-full text-left px-3 py-2 rounded text-sm transition-colors hover:brightness-125"
                style={eventChipStyle(adColor, theme?.mode)}
              >
                {event.title}
              </button>
            );
          })}
        </div>
      )}

      {/* Time grid */}
      <CalendarTimeGrid
        days={days}
        eventsByDay={eventsByDay}
        layoutsByDay={layoutsByDay}
        colorMap={colorMap}
        themeMode={theme?.mode}
        onSelectEvent={openEvent}
        gridRef={gridRef}
        todayStr={todayStr}
        nowTop={nowTop}
        showLocation
        className="border border-port-border rounded-lg overflow-hidden bg-port-card"
      />
    </CalendarViewShell>
  );
}
