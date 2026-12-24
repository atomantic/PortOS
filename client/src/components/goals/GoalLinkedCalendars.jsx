import { CalendarDays, Pencil, Unlink } from '../icons';
import ListLoadError from '../ui/ListLoadError';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import useFormDraft from './useFormDraft';

const ICON_BUTTON = 'min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-port-text-muted disabled:opacity-50';

// An event counts for the goal when it contains this text, in any case. It is no pattern.
function TitleText({ ref, value, onChange }) {
  return (
    <input
      ref={ref}
      type="text"
      maxLength={200}
      value={value}
      onChange={e => onChange(e.target.value)}
      placeholder="Only events that contain this text (optional)"
      aria-label="Only events that contain this text (optional)"
      className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
    />
  );
}

function LinkForm({ link, saving, textRef, onDirty, onSave, onCancel }) {
  const [draft, change] = useFormDraft({ text: link.matchPattern || '' }, onDirty);
  return (
    <form
      aria-label={`Edit the link to ${link.subcalendarName}`}
      className="space-y-1.5"
      onSubmit={(event) => { event.preventDefault(); if (!saving) onSave(draft.text.trim()); }}
    >
      <p className="text-xs text-port-text wrap-anywhere">{link.subcalendarName}</p>
      <TitleText ref={textRef} value={draft.text} onChange={text => change({ text })} />
      <div className="flex gap-1">
        <button type="submit" disabled={saving} className="port-studio-btn port-studio-btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="port-studio-btn">Cancel</button>
      </div>
    </form>
  );
}

export default function GoalLinkedCalendars({
  goal, forms, pendingActions, subcalendars, subcalendarsState, subcalendarsError, retrySubcalendars, selectedCalendar, setSelectedCalendar,
  calendarMatchPattern, setCalendarMatchPattern, handleLinkCalendar, handleUpdateCalendarLink, handleUnlinkCalendar
}) {
  const groupRef = useSwapFocus(goal.linkedCalendars?.length ?? 0);
  const editRef = useSwapFocus(forms.open?.startsWith('calendar:') ? forms.open : null);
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
          {goal.linkedCalendars.map(lc => (forms.open === `calendar:${lc.subcalendarId}` ? (
            <LinkForm
              key={lc.subcalendarId}
              link={lc}
              textRef={editRef}
              saving={pendingActions.has(`edit-calendar:${lc.subcalendarId}`)}
              onDirty={forms.onDirty}
              onSave={async (text) => { if (await handleUpdateCalendarLink(lc, text)) forms.close(); }}
              onCancel={forms.close}
            />
          ) : (
            <div key={lc.subcalendarId} className="flex items-center gap-2 text-xs">
              <div className="flex-1 min-w-0 wrap-anywhere">
                <span className="text-port-text">{lc.subcalendarName}</span>
                {lc.matchPattern && <p className="text-port-text-muted">Only events that contain “{lc.matchPattern}”</p>}
              </div>
              <button
                ref={forms.last === `calendar:${lc.subcalendarId}` ? editRef : undefined}
                type="button"
                onClick={() => forms.show(`calendar:${lc.subcalendarId}`)}
                className={`${ICON_BUTTON} hover:text-port-text`}
                title="Edit" aria-label={`Edit the link to ${lc.subcalendarName}`}
              >
                <Pencil className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => handleUnlinkCalendar(lc.subcalendarId)}
                disabled={pendingActions.has(`unlink-calendar:${lc.subcalendarId}`)}
                className={`${ICON_BUTTON} hover:text-port-error`}
                title="Unlink" aria-label={`Unlink ${lc.subcalendarName}`}
              >
                <Unlink className="w-3 h-3" />
              </button>
            </div>
          )))}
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
          {selectedCalendar && <TitleText value={calendarMatchPattern} onChange={setCalendarMatchPattern} />}
        </div>
      )}
    </div>
  );
}
