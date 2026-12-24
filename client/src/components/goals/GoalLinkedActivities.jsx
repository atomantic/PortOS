import { Link2, Unlink } from '../icons';
import ListLoadError from '../ui/ListLoadError';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { CADENCE_LABELS } from '../meatspace/tabs/calendar/lifeGridMath';

export default function GoalLinkedActivities({
  goal, pendingActions, activities, activitiesState, activitiesError, retryActivities, selectedActivity, setSelectedActivity,
  activityFrequency, setActivityFrequency, activityNote, setActivityNote,
  handleLinkActivity, handleUnlinkActivity
}) {
  const groupRef = useSwapFocus(goal.linkedActivities?.length ?? 0);
  const cadenceLabel = (name) => CADENCE_LABELS[activities.find(a => a.name === name)?.cadence] ?? '';
  const selected = activities.find(a => a.name === selectedActivity);
  const invalidFrequency = activityFrequency !== '' && !(Number(activityFrequency) > 0);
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
          {goal.linkedActivities.map(link => (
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
                onClick={() => handleUnlinkActivity(link.activityName)}
                disabled={pendingActions.has(`unlink-activity:${link.activityName}`)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-gray-600 hover:text-red-400 disabled:opacity-50"
                title="Unlink" aria-label={`Unlink ${link.activityName}`}
              >
                <Unlink className="w-3 h-3" />
              </button>
            </div>
          ))}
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
          <div className="flex flex-wrap items-center gap-1 text-xs text-port-text-muted">
            <input
              type="number"
              min="0.01"
              step="any"
              value={activityFrequency}
              onChange={e => setActivityFrequency(e.target.value)}
              placeholder={String(selected.frequency)}
              aria-label={`Times per ${selected.cadence} for this goal (optional)`}
              title="Leave empty to use the activity's own frequency"
              className="w-16 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
            />
            <span>{CADENCE_LABELS[selected.cadence]}</span>
            <input
              type="text"
              maxLength={500}
              value={activityNote}
              onChange={e => setActivityNote(e.target.value)}
              placeholder="Note (optional)"
              aria-label="Activity note (optional)"
              className="flex-1 min-w-24 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
            />
          </div>
        )}
        </div>
      )}
    </div>
  );
}
