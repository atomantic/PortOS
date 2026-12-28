import { CalendarDays, ChevronLeft, ChevronRight } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import EmptyState from '../EmptyState';
import CalendarDayEvents from './CalendarDayEvents';
import CalendarWindowStatus from './CalendarWindowStatus';
import EventDetail from './EventDetail';

export default function CalendarViewShell({
  heading,
  prevLabel,
  nextLabel,
  onPrev,
  onNext,
  onToday,
  controls = null,
  windowEvents,
  accounts,
  emptyMessage,
  selectedDay,
  selectedEvent,
  colorMap,
  themeMode,
  dayTriggerRef,
  onSelectEvent,
  onCloseDayEvents,
  onCloseEvent,
  children,
}) {
  const { events, loading } = windowEvents;

  return (
    <div className="space-y-4">
      {/* Nav header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            aria-label={prevLabel}
            onClick={onPrev}
            className="p-1.5 min-w-[44px] min-h-[44px] flex items-center justify-center text-gray-400 hover:text-white rounded hover:bg-port-border transition-colors shrink-0"
          >
            <ChevronLeft size={18} />
          </button>
          <button
            type="button"
            aria-label={nextLabel}
            onClick={onNext}
            className="p-1.5 min-w-[44px] min-h-[44px] flex items-center justify-center text-gray-400 hover:text-white rounded hover:bg-port-border transition-colors shrink-0"
          >
            <ChevronRight size={18} />
          </button>
          <h2 className="text-lg font-semibold text-white ml-2 truncate">{heading}</h2>
        </div>
        <button
          type="button"
          onClick={onToday}
          className="px-3 py-1.5 text-sm text-gray-400 hover:text-white bg-port-card border border-port-border rounded hover:bg-port-border transition-colors shrink-0"
        >
          Today
        </button>
      </div>

      {controls}

      <CalendarWindowStatus {...windowEvents} />

      {loading && events.length === 0 ? (
        <div className="flex items-center justify-center py-12">
          <BrailleSpinner text="Loading" />
        </div>
      ) : accounts.length === 0 ? (
        <EmptyState
          icon={CalendarDays}
          title="No calendar connected"
          message={emptyMessage}
          actionTo="/calendar/config"
          actionLabel="Add a calendar account"
        />
      ) : (
        children
      )}

      <CalendarDayEvents
        date={selectedDay}
        windowEvents={windowEvents}
        colorMap={colorMap}
        themeMode={themeMode}
        selectedEvent={selectedEvent}
        triggerRef={dayTriggerRef}
        onEvent={onSelectEvent}
        onClose={onCloseDayEvents}
      />
      {selectedEvent && <EventDetail event={selectedEvent} onClose={onCloseEvent} />}
    </div>
  );
}
