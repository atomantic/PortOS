import { useId, useState } from 'react';
import { useGpuQuietHours } from '../../hooks/useGpuQuietHours.js';
import { reserveGpu, resumeGpu, saveGpuQuietHours } from '../../services/apiSystem.js';
import { formatDateTime } from '../../utils/formatters';

const DEFAULT_SCHEDULE = { enabled: false, start: '18:00', end: '23:00' };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ALL_DAYS = DAYS.map((_, index) => index);
const button = 'rounded border border-port-border px-3 py-1.5 text-xs hover:border-port-accent disabled:opacity-50';
const input = 'rounded border border-port-border bg-port-bg px-2 py-1 text-sm';

export default function GpuQuietHoursControls() {
  const id = useId();
  const { data, loading, error, refetch, updateData } = useGpuQuietHours();
  const [scheduleDraft, setScheduleDraft] = useState(null);
  const [customUntil, setCustomUntil] = useState('');
  const [pending, setPending] = useState(false);
  const schedule = scheduleDraft ?? data?.schedule ?? DEFAULT_SCHEDULE;
  const reservation = data?.reservation;
  const days = schedule.daysOfWeek ?? ALL_DAYS;

  const submit = async (action, onSuccess) => {
    setPending(true);
    try {
      updateData(await action());
      onSuccess?.();
    } catch {
      // The API request reports mutations through the shared toast.
    } finally {
      setPending(false);
    }
  };
  const setSchedule = (patch) => setScheduleDraft({ ...schedule, ...patch });
  const toggleDay = (day) => {
    const next = days.includes(day) ? days.filter((value) => value !== day) : [...days, day].sort();
    setSchedule({ daysOfWeek: next.length === 7 ? undefined : next });
  };

  return (
    <section className="mt-4 space-y-3 border-t border-port-border/60 pt-3" aria-labelledby={id}>
      <h4 id={id} className="text-sm font-semibold text-white">GPU quiet hours</h4>
      <p className="text-xs text-port-text-muted">
        Pauses new PortOS media queue GPU renders on this machine. Running jobs finish normally.
      </p>
      {loading && <p className="text-xs text-port-text-muted">Loading GPU quiet hours…</p>}
      {error && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-port-warning">
          <span>{data ? 'GPU quiet hours could not refresh.' : 'GPU quiet hours unavailable.'}</span>
          <button type="button" className={button} onClick={refetch}>Retry</button>
        </div>
      )}
      {data && (
        <>
          <p className={reservation?.reserved ? 'text-xs text-port-warning' : 'text-xs text-port-text-muted'} role="status">
            {reservation?.reserved
              ? `${reservation.reason}. Eligible ${formatDateTime(reservation.nextEligibleAt)}.`
              : 'No GPU reservation is active.'}
          </p>
          <fieldset disabled={pending} className="space-y-2">
            <legend className="mb-1 text-xs font-medium text-port-text-muted">Reserve GPU until…</legend>
            <div className="flex flex-wrap items-center gap-2">
              {[1, 2, 4].map((hours) => (
                <button type="button" key={hours} className={button}
                  onClick={() => submit(() => reserveGpu(new Date(Date.now() + hours * 3_600_000).toISOString()))}>
                  +{hours}h
                </button>
              ))}
              {reservation?.reserved && (
                <button type="button" className={button} onClick={() => submit(() => resumeGpu())}>Resume now</button>
              )}
            </div>
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              event.preventDefault();
              const time = new Date(customUntil);
              if (time.getTime() > Date.now()) submit(() => reserveGpu(time.toISOString()), () => setCustomUntil(''));
            }}>
              <label className="flex flex-col gap-1 text-xs text-port-text-muted" htmlFor={`${id}-until`}>
                Custom end time (your time zone)
                <input className={`${input} max-w-full`} id={`${id}-until`} type="datetime-local"
                  value={customUntil} onChange={(event) => setCustomUntil(event.target.value)} required />
              </label>
              <button type="submit" className={button} disabled={!(Date.parse(customUntil) > Date.now())}>Reserve</button>
            </form>
          </fieldset>
          <form className="space-y-2" onSubmit={(event) => {
            event.preventDefault();
            submit(() => saveGpuQuietHours(schedule), () => setScheduleDraft(null));
          }}>
            <fieldset disabled={pending} className="space-y-2">
              <legend className="mb-1 text-xs font-medium text-port-text-muted">Recurring schedule ({data.timeZone})</legend>
              <label className="flex items-center gap-2 text-xs" htmlFor={`${id}-enabled`}>
                <input id={`${id}-enabled`} type="checkbox" checked={schedule.enabled}
                  onChange={(event) => setSchedule({ enabled: event.target.checked })} />
                Enable quiet hours
              </label>
              <div className="flex flex-wrap gap-3">
                {['start', 'end'].map((key) => (
                  <label className="flex flex-col gap-1 text-xs capitalize text-port-text-muted" key={key} htmlFor={`${id}-${key}`}>
                    {key}
                    <input className={input} id={`${id}-${key}`} type="time" value={schedule[key]} required
                      onChange={(event) => setSchedule({ [key]: event.target.value })} />
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1" role="group" aria-label="Days the window starts">
                {DAYS.map((day, index) => (
                  <label key={day} className="flex items-center gap-1 text-xs" htmlFor={`${id}-day-${index}`}>
                    <input id={`${id}-day-${index}`} type="checkbox" checked={days.includes(index)}
                      onChange={() => toggleDay(index)} />{day}
                  </label>
                ))}
              </div>
              <p className="text-xs text-port-text-muted">Overnight windows use the day they start.</p>
              <button type="submit" className={button}
                disabled={!scheduleDraft || !days.length || (schedule.enabled && schedule.start === schedule.end)}>Save schedule</button>
            </fieldset>
          </form>
        </>
      )}
    </section>
  );
}
