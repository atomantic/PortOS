// Schedules one manual posting reminder per release and destination in Review Hub.
import { useState } from 'react';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { formatDateTime, localDateKey } from '../../../lib/formatters.js';
import { hashString } from '../../../lib/hashString.js';
import { cancelPostReminder, getPostReminders, schedulePostReminder } from '../../../services/apiMusicVideoPublishing.js';
import ListLoadError from '../../ui/ListLoadError.jsx';
import { CalendarClock } from '../../icons';

const EVENTS = ['brain:threads:changed'];

export default function PostReminder({ project, entry }) {
  const [when, setWhen] = useState('');
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [message, setMessage] = useState('');
  const { target, label } = entry;
  const prefix = project.id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 15);
  const planKey = `post-${target.toLowerCase()}-${prefix}-${hashString(project.id).toString(36)}`;
  const { data, error, refetch, loading, updateData } = useSocketResource(
    ({ signal }) => getPostReminders(planKey, { signal, silent: true }),
    { resourceKey: planKey, events: EVENTS },
  );
  const due = data?.actions?.[0]?.dueAt;
  const initialLoading = loading && !Array.isArray(data?.actions) && !error;
  const busy = saving || cancelling;
  const schedule = async () => {
    const date = new Date(when);
    if (!(date.getTime() > Date.now())) return setMessage('Choose a future time.');
    if (localDateKey(date) !== when.slice(0, 10) || date.getHours() !== Number(when.slice(11, 13))) {
      return setMessage('That time does not exist in your time zone.');
    }
    const id = encodeURIComponent(project.id);
    const path = project.source?.timelineId ? `/media/publish/${id}` : `/music-video/${id}/publish`;
    const title = `Post to ${label} · ${project.name}`.slice(0, 120);
    setSaving(true);
    setMessage('');
    try {
      const result = await schedulePostReminder({ planKey, title, steps: [{
        title, dueAt: date.toISOString(),
        instructions: [`Review the current ${label} draft and video. Check for an existing scheduled or published post before posting. Record the link in Publish.`],
        links: [{ label: 'Open release', url: new URL(path, window.location.origin).href }],
      }] });
      updateData({ actions: result.created });
      setWhen('');
    } catch {
      setMessage('Could not save the reminder. Try again.');
    } finally {
      setSaving(false);
    }
  };
  const cancel = async () => {
    setCancelling(true);
    setMessage('');
    try {
      await cancelPostReminder(planKey);
      updateData({ actions: [] }, { reconcilePending: true });
      await refetch();
    } catch {
      setMessage('Could not cancel the reminder. Try again.');
    } finally {
      setCancelling(false);
    }
  };
  return (
    <details className="text-xs">
      <summary className="cursor-pointer py-2 text-port-accent">
        <CalendarClock className="inline" size={14} /> {due ? `Reminder · ${formatDateTime(due)}` : 'Set posting reminder'}
      </summary>
      <p className="text-port-text-muted">Review Hub will notify you. For automatic posting, schedule in the platform’s composer.</p>
      {error && <ListLoadError what="posting reminder" error={error} onRetry={refetch} retrying={loading} />}
      {initialLoading ? (
        <p role="status" className="py-2 text-port-text-muted">Loading reminder…</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2 py-2">
          <label htmlFor={planKey}>{label} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</label>
          <input id={planKey} type="datetime-local" className="min-w-0 max-w-full rounded border border-port-border bg-port-bg p-2"
            value={when} disabled={busy} onChange={e => { setWhen(e.target.value); setMessage(''); }} />
          <button type="button" className="port-btn port-btn-secondary" disabled={busy || !when || error || loading || !Array.isArray(data?.actions)}
            onClick={schedule}>{saving ? 'Saving…' : due ? 'Reschedule reminder' : 'Save reminder'}</button>
          {due && (
            <button type="button" className="port-btn port-btn-danger" disabled={busy || error || loading}
              onClick={cancel}>{cancelling ? 'Cancelling…' : 'Cancel reminder'}</button>
          )}
        </div>
      )}
      {message && <p role="alert" className="text-port-error">{message}</p>}
    </details>
  );
}
