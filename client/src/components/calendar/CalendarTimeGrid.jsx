import { MapPin } from '../icons';
import { isGoogleEvent } from '../../lib/aiPrivate';
import { formatHourOfDay } from '../../lib/formatters';
import ChronotypeOverlay from './ChronotypeOverlay';
import { HOURS, PX_PER_15MIN, PX_PER_HOUR, START_HOUR, getEventPosition } from './calendarTimeGrid';
import { eventChipStyle, eventKey } from './calendarUtils';

const DENSITY_STYLES = {
  day: {
    rowBorder: 'border-port-border',
    gutter: 'w-16 shrink-0 text-xs text-gray-500 text-right pr-2 pt-1',
    cellBorder: 'border-port-border',
    quarterBorder: 'border-port-border/30',
    overlayLeft: 'left-16',
    columnBorder: '',
    chipPadding: 'px-1.5 py-0.5',
    chipInsetPx: 2,
    chipTitle: 'text-xs',
    nowDot: 'w-2 h-2 rounded-full bg-port-error -ml-1',
    responsiveHourLabels: false,
  },
  week: {
    rowBorder: 'border-port-border/50',
    gutter: 'w-4 sm:w-14 shrink-0 text-[10px] text-gray-500 text-right pr-1 -mt-1.5',
    cellBorder: 'border-port-border/50',
    quarterBorder: 'border-port-border/20',
    overlayLeft: 'left-4 sm:left-14',
    columnBorder: 'border-l border-port-border/50',
    chipPadding: 'px-0.5 py-0.5',
    chipInsetPx: 1,
    chipTitle: 'text-[10px]',
    nowDot: 'w-1.5 h-1.5 rounded-full bg-port-error -ml-0.5',
    responsiveHourLabels: true,
  },
};

export default function CalendarTimeGrid({
  days,
  eventsByDay,
  layoutsByDay,
  colorMap,
  themeMode,
  onSelectEvent,
  gridRef,
  todayStr,
  nowTop,
  compact = false,
  showLocation = !compact,
  className = '',
}) {
  const styles = DENSITY_STYLES[compact ? 'week' : 'day'];
  const showNowLine = nowTop >= 0 && nowTop <= HOURS.length * PX_PER_HOUR;

  return (
    <div ref={gridRef} className={`relative ${className}`.trim()}>
      {HOURS.map(hour => (
        <div
          key={hour}
          className={`flex border-b ${styles.rowBorder} last:border-b-0`}
          style={{ height: PX_PER_HOUR }}
        >
          <div className={styles.gutter}>
            {styles.responsiveHourLabels ? (
              <>
                <span className="hidden sm:inline">{formatHourOfDay(hour)}</span>
                <span className="sm:hidden text-[8px]" aria-label={formatHourOfDay(hour)}>{hour}</span>
              </>
            ) : (
              formatHourOfDay(hour)
            )}
          </div>
          {days.map((day, i) => (
            <div key={day.getTime() || i} className={`flex-1 border-l ${styles.cellBorder} flex flex-col`}>
              {[0, 1, 2, 3].map(q => (
                <div
                  key={q}
                  className={`flex-1 ${q > 0 ? `border-t ${styles.quarterBorder}` : ''}`}
                  style={{ height: PX_PER_15MIN }}
                />
              ))}
            </div>
          ))}
        </div>
      ))}

      {/* Chronotype energy zones (behind events) */}
      <div className={`absolute top-0 bottom-0 ${styles.overlayLeft} right-0`}>
        <ChronotypeOverlay startHour={START_HOUR} pxPerHour={PX_PER_HOUR} />
      </div>

      {/* Events overlay per column */}
      <div className={`absolute top-0 bottom-0 ${styles.overlayLeft} right-0 flex`}>
        {eventsByDay.map((dayEvents, dayIndex) => {
          const day = days[dayIndex];
          const isToday = day.toDateString() === todayStr;
          const layout = layoutsByDay[dayIndex];
          return (
            <div key={day.getTime() || dayIndex} className={`flex-1 relative ${styles.columnBorder}`.trim()}>
              {dayEvents.map(event => {
                const { top, height } = getEventPosition(event, day);
                const key = eventKey(event);
                const { column, totalColumns } = layout.get(key) || { column: 0, totalColumns: 1 };
                const widthPercent = 100 / totalColumns;
                const leftPercent = column * widthPercent;
                const evColor = colorMap.get(event.subcalendarId) || null;
                return (
                  <button
                    type="button"
                    data-ai-private={isGoogleEvent(event) || undefined}
                    key={key}
                    onClick={() => onSelectEvent(event)}
                    className={`absolute ${styles.chipPadding} border-l-2 rounded text-left overflow-hidden transition-colors ${evColor ? 'hover:brightness-125' : 'hover:bg-port-accent/30'}`}
                    style={{
                      top,
                      height,
                      left: `calc(${leftPercent}% + ${styles.chipInsetPx}px)`,
                      width: `calc(${widthPercent}% - ${styles.chipInsetPx * 2}px)`,
                      ...eventChipStyle(evColor, themeMode),
                    }}
                  >
                    {/* Title inherits the graded color from the block. It must NOT
                        carry `text-white`: day mode remaps that utility with
                        `!important`, which beats the inline color. */}
                    <div className={`${styles.chipTitle} leading-tight font-medium truncate`}>{event.title}</div>
                    {showLocation && height > 32 && event.location && (
                      <div className="flex items-center gap-1 text-[10px] text-gray-400 truncate">
                        <MapPin size={10} /> {event.location}
                      </div>
                    )}
                  </button>
                );
              })}

              {/* Current time line */}
              {isToday && showNowLine && (
                <div
                  className="absolute left-0 right-0 flex items-center pointer-events-none z-10"
                  aria-label="Current time"
                  style={{ top: nowTop }}
                >
                  <div className={styles.nowDot} />
                  <div className="flex-1 h-px bg-port-error" />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
