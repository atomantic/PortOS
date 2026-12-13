import { useId, useState } from 'react';
import { Moon, Sun } from '../../icons';
import toast from '../../ui/Toast';
import { updateChronotypeSchedule } from '../../../services/apiGoals.js';

// The usual wake and sleep times feed the chronotype alongside the genome markers,
// so a user without a genome upload still gets a behavioral chronotype.
export default function ChronotypeScheduleEditor({ chronotype, onSaved }) {
  const behavior = chronotype?.behavioralData || {};
  const [editing, setEditing] = useState(false);
  const [wake, setWake] = useState('');
  const [sleep, setSleep] = useState('');
  const [saving, setSaving] = useState(false);
  const id = useId();

  const open = () => {
    setWake(behavior.preferredWakeTime || '');
    setSleep(behavior.preferredSleepTime || '');
    setEditing(true);
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!wake && !sleep) { toast.error('Enter a wake time or a sleep time'); return; }
    setSaving(true);
    const saved = await updateChronotypeSchedule({
      ...(wake ? { preferredWakeTime: wake } : {}),
      ...(sleep ? { preferredSleepTime: sleep } : {}),
    }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not save the sleep schedule');
      return null;
    });
    setSaving(false);
    if (!saved) return;
    toast.success(`Chronotype updated: ${saved.type}`);
    setEditing(false);
    onSaved(saved);
  };

  if (!editing) {
    const hasSchedule = behavior.preferredWakeTime || behavior.preferredSleepTime;
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-400">
        <span>
          {hasSchedule
            ? `Usual schedule: wake ${behavior.preferredWakeTime || '—'} · sleep ${behavior.preferredSleepTime || '—'}`
            : 'No usual wake or sleep time set'}
        </span>
        <button
          type="button"
          onClick={open}
          className="min-h-[44px] pointer-fine:sm:min-h-8 px-3 py-1.5 rounded border border-port-border text-gray-300 hover:text-white hover:border-port-accent"
        >
          {hasSchedule ? 'Edit sleep schedule' : 'Set sleep schedule'}
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-2 border-t border-port-border pt-3">
      <div className="flex flex-wrap gap-3">
        <div>
          <label htmlFor={`${id}-wake`} className="flex items-center gap-1 text-xs text-gray-400 mb-1">
            <Sun className="w-3 h-3" /> Usual wake time
          </label>
          <input
            id={`${id}-wake`}
            type="time"
            value={wake}
            onChange={(e) => setWake(e.target.value)}
            className="px-2 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white focus:border-port-accent focus:outline-hidden"
          />
        </div>
        <div>
          <label htmlFor={`${id}-sleep`} className="flex items-center gap-1 text-xs text-gray-400 mb-1">
            <Moon className="w-3 h-3" /> Usual sleep time
          </label>
          <input
            id={`${id}-sleep`}
            type="time"
            value={sleep}
            onChange={(e) => setSleep(e.target.value)}
            className="px-2 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white focus:border-port-accent focus:outline-hidden"
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={saving}
          className="min-h-[44px] pointer-fine:sm:min-h-8 px-3 py-1.5 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-xs disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          disabled={saving}
          className="min-h-[44px] pointer-fine:sm:min-h-8 px-3 py-1.5 rounded border border-port-border text-xs text-gray-300 hover:text-white disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
