import { useRef, useMemo } from 'react';
import { useCalendarWindowEvents } from '../../hooks/useCalendarWindowEvents';
import CalendarViewShell from './CalendarViewShell';
import CalendarTimeGrid from './CalendarTimeGrid';
import { buildSubcalendarColorMap, bucketEventsByDay, eventChipStyle, eventKey, calendarDateFromParam } from './calendarUtils';
import { PX_PER_HOUR, layoutEvents } from './calendarTimeGrid';
import { useOpeningHour } from './useOpeningHour';
import { useThemeContext } from '../ThemeContext';
import { formatMonthDay, formatWeekdayShort, formatDateShort, formatDateFull, localDateKey } from '../../lib/formatters';
import useUrlParams from '../../hooks/useUrlParams';
import { useTimeTick } from '../../hooks/useTimeTick';
import { isGoogleEvent } from '../../lib/aiPrivate';

function getWeekStart(date) {
  const d = new Date(date);
  d.setDate(d.getDate() - d.getDay());
  d.setHours(0, 0, 0, 0);
  return d;
}

function getWeekDays(weekStart) {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + i);
    return d;
  });
}

export default function WeekView({ accounts }) {
  const [searchParams, updateParams] = useUrlParams();
  const weekParam = searchParams.get('week');
  const weekStart = useMemo(() => getWeekStart(calendarDateFromParam(weekParam)), [weekParam]);
  const weekKey = localDateKey(weekStart);
  const dayTriggerRef = useRef(null);
  const { theme } = useThemeContext();

  const weekDays = useMemo(() => getWeekDays(weekStart), [weekStart]);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 7);
  const weekStartIso = weekStart.toISOString();
  const weekEndIso = weekEnd.toISOString();

  const windowEvents = useCalendarWindowEvents(weekStartIso, weekEndIso);
  const { events, complete, error } = windowEvents;

  const navigate = (weeks) => {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + weeks * 7);
    updateParams({ week: localDateKey(d), day: null, event: null });
  };

  const goToday = () => updateParams({ week: localDateKey(getWeekStart(new Date())), day: null, event: null });
  const openEvent = event => updateParams({ week: weekKey, event: `${event.accountId}:${event.id}` });
  const selectedDay = weekDays.find(day => localDateKey(day) === searchParams.get('day'));

  const colorMap = useMemo(() => buildSubcalendarColorMap(accounts), [accounts]);
  const headerRef = useRef(null);
  const gridRef = useOpeningHour({ rangeKey: weekKey, days: weekDays, events, ready: complete || Boolean(error), headerRef });
  const selectedEventKey = searchParams.get('event');
  const selectedEvent = events.find((event) => `${event.accountId}:${event.id}` === selectedEventKey) || null;

  // Group events by day in a single pass
  const { timed: eventsByDay, allDay: allDayByDay } = useMemo(
    () => bucketEventsByDay(events, weekDays, { splitAllDay: true }),
    [events, weekDays],
  );

  // Memoize layouts per day
  const layoutsByDay = useMemo(
    () => eventsByDay.map((dayEvents, index) => layoutEvents(dayEvents, weekDays[index])),
    [eventsByDay, weekDays]
  );

  const now = new Date(useTimeTick());
  const todayStr = now.toDateString();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const nowTop = (nowMinutes / 60) * PX_PER_HOUR;

  const weekLabel = `${formatMonthDay(weekDays[0])} - ${formatDateShort(weekDays[6])}`;

  return (
    <CalendarViewShell
      heading={weekLabel}
      prevLabel="Previous week"
      nextLabel="Next week"
      onPrev={() => navigate(-1)}
      onNext={() => navigate(1)}
      onToday={goToday}
      windowEvents={windowEvents}
      accounts={accounts}
      emptyMessage="Connect a calendar account to see your week."
      selectedDay={selectedDay}
      selectedEvent={selectedEvent}
      colorMap={colorMap}
      themeMode={theme?.mode}
      dayTriggerRef={dayTriggerRef}
      onSelectEvent={openEvent}
      onCloseDayEvents={() => updateParams({ day: null, event: null })}
      onCloseEvent={() => updateParams({ event: null })}
    >
      <div className="-mx-2 sm:mx-0 border border-port-border rounded-lg max-[24rem]:overflow-auto bg-port-card">
        {/* Keep every row aligned even when seven touch targets need horizontal scrolling. */}
        <div className="min-w-[324px] sm:min-w-[364px]">
          {/* Day headers; the negative inset reaches over the padding of the page's scroll area */}
          <div ref={headerRef} className="flex border-b border-port-border rounded-t-lg sticky -top-4 bg-port-card z-20">
            <div className="w-4 sm:w-14 shrink-0" />
            {weekDays.map((day, i) => {
              const isToday = day.toDateString() === todayStr;
              return (
                <button
                  key={i}
                  type="button"
                  aria-label={`View day events for ${formatDateFull(day)}`}
                  onClick={e => {
                    dayTriggerRef.current = e.currentTarget;
                    updateParams({ week: weekKey, day: localDateKey(day), event: null });
                  }}
                  className={`flex-1 min-w-[44px] min-h-[44px] text-center py-2 text-xs font-medium border-l border-port-border ${isToday ? 'text-port-accent' : 'text-gray-400'}`}
                >
                  <div>{formatWeekdayShort(day)}</div>
                  <div className={`text-lg ${isToday ? 'bg-port-accent text-port-on-accent rounded-full w-8 h-8 flex items-center justify-center mx-auto' : ''}`}>
                    {day.getDate()}
                  </div>
                </button>
              );
            })}
          </div>

          {/* All-day row */}
          {allDayByDay.some(d => d.length > 0) && (
            <div className="flex border-b border-port-border">
              <div className="w-4 sm:w-14 shrink-0 text-[10px] text-gray-500 text-right pr-1 pt-1"><span className="hidden sm:inline">All day</span></div>
              {allDayByDay.map((dayEvents, i) => (
                <div key={i} className="flex-1 min-w-0 border-l border-port-border p-0.5 min-h-[28px]">
                  {dayEvents.map(event => {
                    const adColor = colorMap.get(event.subcalendarId) || null;
                    return (
                      <button
                        type="button"
                        data-ai-private={isGoogleEvent(event) || undefined}
                        key={eventKey(event)}
                        onClick={() => openEvent(event)}
                        className="w-full text-left px-1 py-0.5 rounded text-[10px] pointer-coarse:min-h-11 truncate transition-colors hover:brightness-125"
                        style={eventChipStyle(adColor, theme?.mode)}
                      >
                        {event.title}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}

          {/* Time grid */}
          <CalendarTimeGrid
            days={weekDays}
            eventsByDay={eventsByDay}
            layoutsByDay={layoutsByDay}
            colorMap={colorMap}
            themeMode={theme?.mode}
            onSelectEvent={openEvent}
            gridRef={gridRef}
            todayStr={todayStr}
            nowTop={nowTop}
            compact
          />
        </div>
      </div>
    </CalendarViewShell>
  );
}
