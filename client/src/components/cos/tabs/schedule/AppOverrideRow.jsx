import { memo, useId, useState } from 'react';
import AppIcon from '../../../AppIcon';
import ToggleSwitch from '../../../ToggleSwitch';
import { ChevronRight } from '../../../icons';
import { useSaveQueue } from '../../../../hooks/useSaveQueue';
import { appTaskOptions, readOnlyManagedNote, toggleAppFileIssues, toggleAppTaskOption } from '../../appTaskOptions';
import AppOverrideForm from './AppOverrideForm';
import { describeAppChanges, overrideSelectFields } from './appOverrideFields';
import { setMetadataOverride, taskDisplayLabel } from './scheduleConstants';

// One app: its name, what it changes from the global defaults, and the switch that
// turns the task on for it. The settings themselves open under the name.
const AppOverrideRow = memo(function AppOverrideRow({ app, taskType, config, inheritedProviderText, providers, providersLoaded = true, override: savedOverride, onUpdate }) {
  // The server replaces taskMetadata whole, so each save starts from the one before it. A rejected or
  // refused `onUpdate` has already shown its error.
  const { value: override, save } = useSaveQueue(savedOverride, async (patch, current) => {
    const saved = await onUpdate(app.id, taskType, patch).then((ok) => ok !== false, () => false);
    return saved ? { ...current, ...patch } : null;
  });
  const [open, setOpen] = useState(false);
  const formId = useId();
  // The switch turns the scheduled task on or off for the app. It is not a
  // "use my changes" flag, so its name says which task, which app and the state.
  const isEnabled = override?.enabled === true;
  const taskLabel = taskDisplayLabel(taskType, config);
  const options = appTaskOptions(config, override?.taskMetadata, app);
  const selectFields = overrideSelectFields({ taskType, config, app, metadata: override?.taskMetadata, opensPR: options.openPR.on });
  const changes = describeAppChanges({ taskType, config, override, options, selectFields, providers });

  const handleToggle = () => save((current) => ({ enabled: !isEnabled, interval: current?.interval || null }));

  // Every single-value setting. Saving a schedule also states whether the task is on, as the switch does.
  const handlePatch = (patch) => save((current) => ('interval' in patch ? { enabled: current?.enabled === true, ...patch } : patch));

  // '' follows the global default again (see setMetadataOverride for the set-or-clear rule).
  const handleMetadata = (field, value) => save((current) => ({
    taskMetadata: setMetadataOverride(current?.taskMetadata, field, value),
  }));

  // Asks for a state rather than a flip, so a read that already has the change does not undo it on screen.
  const handleOptionToggle = (field) => {
    const wanted = !options[field].on;
    save((current) => {
      const own = current?.taskMetadata;
      if (appTaskOptions(config, own, app)[field].on === wanted) return { taskMetadata: own ?? null };
      return { taskMetadata: field === 'fileIssues' ? toggleAppFileIssues(config, own) : toggleAppTaskOption(config, own, app, field) };
    });
  };

  return (
    <div>
      <div className="flex items-center gap-3 pr-3 hover:bg-port-border/20">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-controls={open ? formId : undefined}
          className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pl-3 text-left"
        >
          <ChevronRight size={16} aria-hidden="true" className={`shrink-0 text-port-text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
          <AppIcon icon={app.icon || 'package'} appId={app.id} hasAppIcon={!!app.appIconPath} size={20} className="shrink-0 text-port-text-muted" />
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-sm font-medium ${isEnabled ? 'text-port-text' : 'text-port-text-muted'}`}>{app.name}</span>
            {/* An app without changes says nothing, so the ones that differ stand out. */}
            {changes.length > 0 && <span className="block text-xs text-port-accent-text first-letter:uppercase">{changes.join(' · ')}</span>}
          </span>
        </button>
        <ToggleSwitch enabled={isEnabled} onChange={handleToggle} size="sm" ariaLabel={`${taskLabel} enabled for ${app.name}: ${isEnabled ? 'on' : 'off'}`} />
      </div>
      {open && (
        <div id={formId} role="group" aria-label={`${taskLabel} settings for ${app.name}`} className="border-t border-port-border/50 bg-port-bg/40 px-3 py-4">
          <AppOverrideForm
            {...{ app, taskType, config, override, options, selectFields, inheritedProviderText, providers, providersLoaded }}
            managedNote={readOnlyManagedNote(config, options)}
            onPatch={handlePatch}
            onMetadata={handleMetadata}
            onToggle={handleOptionToggle}
          />
        </div>
      )}
    </div>
  );
});

export default AppOverrideRow;
