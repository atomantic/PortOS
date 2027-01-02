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

const primaryButtonClass = 'port-btn port-btn-primary min-h-[44px]';
const tintButtonClass = 'port-btn port-btn-tint min-h-[44px]';
const secondaryButtonClass = 'port-btn port-btn-secondary min-h-[44px]';

export function SendTimePicker({ draftId, sendAt, disabled, onChoose, onClose }) {
  const [when, setWhen] = useState(() => toDateTimeInput(sendAt));
  const [error, setError] = useState(null);
  const now = useTimeTick();
  const inputId = `draft-send-at-${draftId}`;

  const parsedWhen = when ? new Date(when) : null;
  const isFuturePreview = Boolean(
    parsedWhen && Number.isFinite(parsedWhen.getTime()) && parsedWhen.getTime() > Date.now()
  );

  const stageTime = (date) => {
    setWhen(toDateTimeInput(date));
    setError(null);
  };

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
        <button type="button" disabled={disabled} onClick={() => stageTime(inOneHour())} className={secondaryButtonClass}>In 1 hour</button>
        <button type="button" disabled={disabled} onClick={() => stageTime(tomorrowMorning())} className={secondaryButtonClass}>Tomorrow at 8:00 AM</button>
        <div className="min-w-0">
          <label htmlFor={inputId} className="block text-xs text-port-text-muted mb-1">
            Date and time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </label>
          <input id={inputId} type="datetime-local" value={when} disabled={disabled}
            aria-describedby={error ? `${inputId}-error` : undefined}
            onChange={event => { setWhen(event.target.value); setError(null); }}
            className="min-h-[44px] min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 text-port-text" />
        </div>
        <button type="submit" disabled={disabled || !when} className={primaryButtonClass}>Save time</button>
        <button type="button" onClick={onClose} className={secondaryButtonClass}>Close</button>
      </div>
      {isFuturePreview && (
        <p className="text-port-text">
          Will send{' '}
          <time dateTime={parsedWhen.toISOString()} title={formatDateTime(parsedWhen)}>
            {describeSendTime(parsedWhen, now)}
          </time>
        </p>
      )}
      {error && <p id={`${inputId}-error`} role="alert" className="text-port-error">{error}</p>}
      <p className="text-port-text-muted">
        PortOS must be running then. It sends up to 30 minutes late, and otherwise keeps the draft and notifies you.
      </p>
    </form>
  );
}

export function ScheduledSend({
  sendAt,
  editing,
  canSend,
  sendBlocked,
  cancelBlocked,
  confirmingSendNow = false,
  onChange,
  onCancel,
  onSendNow,
}) {
  // "tomorrow" becomes "today" while the page stays open.
  const now = useTimeTick();
  return (
    <div data-voice-guard="exclude" className="flex flex-wrap items-center gap-2 text-sm text-port-text">
      <div className="flex items-start gap-2 min-w-0">
        <CalendarClock size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-port-accent" />
        <span>
          Sends <time dateTime={sendAt} title={formatDateTime(sendAt)}>{describeSendTime(sendAt, now)}</time>
          {editing && '. Saving changes cancels this send time and withdraws approval — approve again before rescheduling.'}
        </span>
      </div>
      {(canSend || !editing) && (
        <div className="flex flex-wrap items-center gap-2">
          {canSend && (
            <button type="button" disabled={sendBlocked} onClick={onChange} className={tintButtonClass}>
              Change
            </button>
          )}
          {!editing && (
            <button type="button" disabled={cancelBlocked} onClick={onCancel} className={secondaryButtonClass} aria-label="Cancel scheduled send">
              Cancel
            </button>
          )}
        </div>
      )}
      {canSend && (
        <div className="flex items-center sm:ml-auto sm:pl-3 sm:border-l sm:border-port-border">
          <button
            type="button"
            disabled={sendBlocked}
            onClick={onSendNow}
            aria-expanded={confirmingSendNow}
            className={secondaryButtonClass}
          >
            Send now
          </button>
        </div>
      )}
    </div>
  );
}
