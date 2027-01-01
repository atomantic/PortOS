/**
 * "Send later" for an approved message draft: the time picker, and the line that shows a chosen time.
 *
 * A chosen time sends from the user's account without another click, so the click that chooses it stays
 * out of the voice index, as Send does.
 */
import { useState } from 'react';
import { CalendarClock } from '../icons';
import { useTimeTick } from '../../hooks/useTimeTick';
import { formatDateTime } from '../../lib/formatters';
import { describeSendTime, inOneHour, tomorrowMorning } from './sendTimes';
import { toDateTimeInput } from '../../lib/dateTimeInput';

const buttonClass = 'port-btn port-btn-secondary min-h-[44px]';

export function SendTimePicker({ draftId, sendAt, disabled, onChoose, onClose }) {
  const [when, setWhen] = useState(() => toDateTimeInput(sendAt));
  const [error, setError] = useState(null);
  const inputId = `draft-send-at-${draftId}`;

  const save = (event) => {
    event.preventDefault();
    const date = new Date(when);
    if (!(date.getTime() > Date.now())) {
      setError('Choose a date and time in the future.');
      return;
    }
    onChoose(date);
  };

  return (
    <form onSubmit={save} noValidate data-voice-guard="exclude" aria-label="Send later"
      className="rounded border border-port-border p-3 space-y-2 text-sm">
      <div className="flex flex-wrap items-end gap-2">
        <button type="button" disabled={disabled} onClick={() => onChoose(inOneHour())} className={buttonClass}>In 1 hour</button>
        <button type="button" disabled={disabled} onClick={() => onChoose(tomorrowMorning())} className={buttonClass}>Tomorrow at 8:00</button>
        <div className="min-w-0">
          <label htmlFor={inputId} className="block text-xs text-port-text-muted mb-1">
            Date and time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </label>
          <input id={inputId} type="datetime-local" value={when} disabled={disabled}
            aria-describedby={error ? `${inputId}-error` : undefined}
            onChange={event => { setWhen(event.target.value); setError(null); }}
            className="min-h-[44px] min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 text-port-text" />
        </div>
        <button type="submit" disabled={disabled || !when} className={buttonClass}>Save time</button>
        <button type="button" onClick={onClose} className={buttonClass}>Close</button>
      </div>
      {error && <p id={`${inputId}-error`} role="alert" className="text-port-error">{error}</p>}
      <p className="text-port-text-muted">
        PortOS must be running then. It sends up to 30 minutes late, and otherwise keeps the draft and notifies you.
      </p>
    </form>
  );
}

export function ScheduledSend({ sendAt, editing, canSend, sendBlocked, cancelBlocked, onChange, onCancel, onSendNow }) {
  // "tomorrow" becomes "today" while the page stays open.
  const now = useTimeTick();
  return (
    <div data-voice-guard="exclude" className="flex flex-wrap items-center gap-2 text-sm text-port-text">
      <CalendarClock size={16} className="shrink-0 text-port-accent" />
      <span>
        Sends <time dateTime={sendAt} title={formatDateTime(sendAt)}>{describeSendTime(sendAt, now)}</time>
        {editing && '. Saving a change cancels this time.'}
      </span>
      {canSend && <button type="button" disabled={sendBlocked} onClick={onChange} className={buttonClass}>Change</button>}
      {!editing && (
        <button type="button" disabled={cancelBlocked} onClick={onCancel} className={buttonClass} aria-label="Cancel scheduled send">Cancel</button>
      )}
      {canSend && <button type="button" disabled={sendBlocked} onClick={onSendNow} className={buttonClass}>Send now</button>}
    </div>
  );
}
