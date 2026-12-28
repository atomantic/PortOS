import { Bell, Target, Layers } from '../../icons';
import ToggleSwitch from '../../ToggleSwitch';
import { GOAL_DEFS } from './constants';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';
import { PRESETS, SESSION_MODULE_OPTIONS } from './PostDrillConfigMeta';

export default function PostDrillGeneralTab({
  onApplyPreset,
  reminderEnabled,
  onToggleReminder,
  reminderTime,
  onChangeReminderTime,
  goals,
  onSetGoalField,
  sessionModules,
  onToggleModule,
  hasRunnableMemoryDrill,
  memoryItemsState,
}) {
  return (
    <div className="space-y-6">
      {/* Presets — batch-set flags across domains; a subsequent Save persists them */}
      <div className="flex flex-wrap items-center gap-2 p-3 bg-port-card border border-port-border rounded-lg">
        <span className="text-xs text-port-text-muted uppercase tracking-wider mr-1">Presets</span>
        {PRESETS.map(preset => (
          <button
            key={preset.id}
            type="button"
            onClick={() => onApplyPreset(preset.id)}
            className="px-3 py-1.5 pointer-coarse:min-h-11 text-xs font-medium text-port-text bg-port-bg border border-port-border rounded-full hover:border-port-accent transition-colors"
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* Daily Reminder Section — opt-in, off by default; no LLM calls */}
      <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bell size={16} className="text-port-accent" />
            <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Daily Reminder</h3>
          </div>
          <ToggleSwitch size="sm" enabled={reminderEnabled} onChange={onToggleReminder} ariaLabel="Daily reminder" activeColor="bg-port-accent" />
        </div>
        <p className="text-xs text-port-text-muted">
          Off by default. When enabled, you'll get an in-app nudge at the chosen time if today's {WORKSPACES.brainTraining.label} is still incomplete — nothing fires once you've done a session, and no AI calls are involved.
        </p>
        {reminderEnabled && (
          <div>
            <label htmlFor="postReminderTime" className="block text-xs text-port-text-muted mb-1">
              Remind me at
            </label>
            <input
              id="postReminderTime"
              type="time"
              value={reminderTime}
              onChange={e => onChangeReminderTime(e.target.value)}
              className="bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-port-text focus:border-port-accent focus:outline-hidden"
            />
          </div>
        )}
      </div>

      {/* Goals Section — optional practice targets (issue #2100). Leave a field
          blank to leave that goal unset; the launcher/widget only show goals
          with a value. */}
      <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
        <div className="flex items-center gap-2">
          <Target size={16} className="text-port-accent" />
          <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Goals</h3>
        </div>
        <p className="text-xs text-port-text-muted">
          Optional. Set a target and the launcher and {WORKSPACES.brainTraining.widgetTitle} widget show your progress toward it. Leave blank to hide a goal.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {GOAL_DEFS.map(def => (
            <div key={def.key}>
              <label htmlFor={`goal-${def.key}`} className="block text-xs text-port-text-muted mb-1">
                {def.label}{def.unit ? ` (${def.unit})` : ''}
              </label>
              <input
                id={`goal-${def.key}`}
                type="number"
                min="1"
                max={def.max}
                inputMode="numeric"
                value={goals[def.key] ?? ''}
                onChange={e => onSetGoalField(def.key, e.target.value)}
                placeholder="—"
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-port-text placeholder-port-text-muted focus:border-port-accent focus:outline-hidden"
              />
            </div>
          ))}
        </div>
      </div>

      {/* Session Composition — which modules a Full/Quick composed session draws
          from (issue #2100). LLM drills are excluded by default so they never
          run without provider-cost consent; check "Wit & Memory (AI)" to opt in. */}
      <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
        <div className="flex items-center gap-2">
          <Layers size={16} className="text-port-accent" />
          <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Session Composition</h3>
        </div>
        <p className="text-xs text-port-text-muted">
          Which modules a Full Test or Quick session mixes together. AI (LLM) drills are off by default so they never run without your say-so — enable them here to include them in composed sessions.
        </p>
        <div className="flex flex-wrap gap-2">
          {SESSION_MODULE_OPTIONS.map(opt => {
            const on = sessionModules.includes(opt.id);
            const memoryUnavailable = opt.id === 'memory' && !hasRunnableMemoryDrill;
            const unavailableReason = memoryItemsState.status === 'loading'
              ? 'Checking memory items…'
              : memoryItemsState.status === 'error'
                ? 'Memory items could not be loaded.'
                : 'Enable Memory, a runnable drill, and an item in Practice Plan first.';
            return (
              <div key={opt.id} className="flex flex-col gap-1">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={memoryUnavailable && !on}
                  onClick={() => onToggleModule(opt.id)}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors ${
                    on
                      ? 'bg-port-accent/20 text-port-accent border-port-accent/50'
                      : 'bg-port-bg text-port-text-muted border-port-border hover:text-port-text'
                  } disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:text-port-text-muted`}
                >
                  {opt.label}
                </button>
                {memoryUnavailable && <span className="max-w-48 text-xs text-port-text-muted">{unavailableReason}</span>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
