import { Link2, Pencil, Unlink } from '../icons';
import ListLoadError from '../ui/ListLoadError';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { CADENCE_LABELS } from '../meatspace/tabs/calendar/lifeGridMath';
import useFormDraft from './useFormDraft';

const NOTE_MAX = 500;
const FIELD = 'bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text';
const ICON_BUTTON = 'min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-port-text-muted disabled:opacity-50';
const isInvalidFrequency = (value) => value !== '' && !(Number(value) > 0);

// `activity` is absent when the linked one no longer exists: its note can still be corrected.
function FrequencyAndNote({ activity, frequency, onFrequency, frequencyRef, note, onNote }) {
  return (
    <div className="flex flex-wrap items-center gap-1 text-xs text-port-text-muted">
      <input
        ref={frequencyRef}
        type="number"
        min="0.01"
        step="any"
        value={frequency}
        onChange={e => onFrequency(e.target.value)}
        placeholder={activity && String(activity.frequency)}
        aria-label={activity ? `Times per ${activity.cadence} for this goal (optional)` : 'Times for this goal (optional)'}
        title="Leave empty to use the activity's own frequency"
        className={`w-16 ${FIELD}`}
      />
      <span>{CADENCE_LABELS[activity?.cadence] ?? '×'}</span>
      <input
        type="text"
        maxLength={NOTE_MAX}
        value={note}
        onChange={e => onNote(e.target.value)}
        placeholder="Note (optional)"
        aria-label="Activity note (optional)"
        className={`flex-1 min-w-24 ${FIELD}`}
      />
    </div>
  );
}

function LinkForm({ link, activity, saving, frequencyRef, onDirty, onSave, onCancel }) {
  const [draft, change] = useFormDraft({ frequency: String(link.requiredFrequency || ''), note: link.note || '' }, onDirty);
  const invalid = isInvalidFrequency(draft.frequency);
  return (
    <form
      aria-label={`Edit the link to ${link.activityName}`}
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || saving) return;
        onSave({ requiredFrequency: draft.frequency ? Number(draft.frequency) : null, note: draft.note.trim() });
      }}
    >
      <p className="text-xs text-port-text wrap-anywhere">{link.activityName}</p>
      <FrequencyAndNote
        activity={activity} frequencyRef={frequencyRef}
        frequency={draft.frequency} onFrequency={frequency => change({ frequency })}
        note={draft.note} onNote={note => change({ note })}
      />
      <div className="flex gap-1">
        <button type="submit" disabled={saving || invalid} className="port-studio-btn port-studio-btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="port-studio-btn">Cancel</button>
      </div>
    </form>
  );
}

export default function GoalLinkedActivities({
  goal, forms, pendingActions, activities, activitiesState, activitiesError, retryActivities, selectedActivity, setSelectedActivity,
  activityFrequency, setActivityFrequency, activityNote, setActivityNote,
  handleLinkActivity, handleUpdateActivityLink, handleUnlinkActivity
}) {
  const groupRef = useSwapFocus(goal.linkedActivities?.length ?? 0);
  const editRef = useSwapFocus(forms.open?.startsWith('activity:') ? forms.open : null);
  const cadenceLabel = (name) => CADENCE_LABELS[activities.find(a => a.name === name)?.cadence] ?? '';
  const selected = activities.find(a => a.name === selectedActivity);
  const invalidFrequency = isInvalidFrequency(activityFrequency);
  return (
    <div ref={groupRef} role="group" aria-label="Linked activities">
      <div className="flex items-center gap-1 mb-2">
        <Link2 className="w-3.5 h-3.5 text-gray-500" />
        <span className="text-xs font-medium text-gray-400">
          Activities ({goal.linkedActivities?.length || 0})
        </span>
      </div>
      {goal.linkedActivities?.length > 0 && (
        <div className="space-y-1 mb-2">
          {goal.linkedActivities.map(link => (forms.open === `activity:${link.activityName}` ? (
            <LinkForm
              key={link.activityName}
              link={link}
              activity={activities.find(a => a.name === link.activityName)}
              frequencyRef={editRef}
              saving={pendingActions.has(`edit-activity:${link.activityName}`)}
              onDirty={forms.onDirty}
              onSave={async (data) => { if (await handleUpdateActivityLink(link.activityName, data)) forms.close(); }}
              onCancel={forms.close}
            />
          ) : (
            <div key={link.activityName} className="flex items-center gap-2 text-xs">
              <div className="flex-1 min-w-0 wrap-anywhere">
                <span className="text-port-text">{link.activityName}</span>
                {link.requiredFrequency > 0 && (
                  <span className="text-port-text-muted">{` · ${link.requiredFrequency}${cadenceLabel(link.activityName) || '×'}`}</span>
                )}
                {activitiesState === 'ready' && !activities.some(a => a.name === link.activityName) && (
                  <p className="text-port-warning">This activity no longer exists, so it does not count. Unlink it, or link another one.</p>
                )}
                {link.note && <p className="text-port-text-muted">{link.note}</p>}
              </div>
              <button
                ref={forms.last === `activity:${link.activityName}` ? editRef : undefined}
                type="button"
                onClick={() => forms.show(`activity:${link.activityName}`)}
                className={`${ICON_BUTTON} hover:text-port-text`}
                title="Edit" aria-label={`Edit the link to ${link.activityName}`}
              >
                <Pencil className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => handleUnlinkActivity(link.activityName)}
                disabled={pendingActions.has(`unlink-activity:${link.activityName}`)}
                className={`${ICON_BUTTON} hover:text-port-error`}
                title="Unlink" aria-label={`Unlink ${link.activityName}`}
              >
                <Unlink className="w-3 h-3" />
              </button>
            </div>
          )))}
        </div>
      )}
      {activitiesState === 'error' && (
        <ListLoadError what="activities" error={activitiesError} onRetry={retryActivities} />
      )}
      {activitiesState === 'loading' && <p className="text-xs text-gray-500">Loading activities…</p>}
      {activitiesState === 'ready' && activities.length === 0 && (
        <p className="text-xs text-gray-500">No activities available to link.</p>
      )}
      {activities.length > 0 && (
        <div className="space-y-1">
        <div className="flex gap-1">
          <select
            aria-label="Activity"
            value={selectedActivity}
            onChange={e => { setSelectedActivity(e.target.value); setActivityFrequency(''); }}
            className="flex-1 min-w-0 w-full truncate bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
          >
            <option value="">Link activity...</option>
            {activities
              .filter(a => !goal.linkedActivities?.some(l => l.activityName === a.name))
              .map(a => <option key={a.name} value={a.name}>{a.name}</option>)}
          </select>
          <button
            onClick={handleLinkActivity}
            disabled={!selectedActivity || invalidFrequency || pendingActions.has('link-activity')}
            className="port-studio-btn port-btn-tint shrink-0 px-2 py-1 text-xs rounded disabled:opacity-50"
          >
            Link
          </button>
        </div>
        {selected && (
          <FrequencyAndNote
            activity={selected}
            frequency={activityFrequency} onFrequency={setActivityFrequency}
            note={activityNote} onNote={setActivityNote}
          />
        )}
        </div>
      )}
    </div>
  );
}
