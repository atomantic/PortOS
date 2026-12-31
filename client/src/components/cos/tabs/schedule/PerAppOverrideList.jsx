import { useState } from 'react';
import { providerModelLabel } from '../../../../lib/providers/providerAssignments';
import { sortByLabel } from '../../../../lib/sortByLabel';
import AppOverrideRow from './AppOverrideRow';
import { taskDisplayLabel } from './scheduleConstants';

export default function PerAppOverrideList({ taskType, config, apps, providers, providersLoaded = true, onUpdateOverride, onBulkToggleOverride }) {
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const activeApps = sortByLabel(apps?.filter(app => !app.archived) || []);
  const appOverrides = config.appOverrides || {};
  // List-invariant, so it's resolved once here rather than per row: what an app
  // that pins nothing of its own actually runs on.
  const inheritedProviderText = config.providerId
    ? providerModelLabel(providers || [], config.providerId, config.model)
    : 'the active provider';

  if (activeApps.length === 0) return null;

  const enabledCount = activeApps.filter(app => appOverrides[app.id]?.enabled === true).length;
  const allEnabled = enabledCount === activeApps.length;
  const taskLabel = taskDisplayLabel(taskType, config);

  const handleBulkToggle = async () => {
    setBulkUpdating(true);
    const newEnabled = !allEnabled;
    try {
      await onBulkToggleOverride(taskType, newEnabled);
    } finally {
      setBulkUpdating(false);
    }
  };

  return (
    <div className="@container/app-options">
      <div className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium text-port-text">On for {enabledCount} of {activeApps.length} {activeApps.length === 1 ? 'app' : 'apps'}</h3>
          <p className="mt-0.5 text-xs text-port-text-muted">
            Open an app to change its settings. Anything left on Default follows the global defaults.
          </p>
        </div>
        <button
          type="button"
          onClick={handleBulkToggle}
          disabled={bulkUpdating}
          title={`${allEnabled ? 'Stop' : 'Start'} running ${taskLabel} for every active app`}
          className="port-btn port-btn-secondary shrink-0"
        >
          {allEnabled ? 'Turn off for all' : 'Turn on for all'}
        </button>
      </div>
      <div className="overflow-hidden rounded-lg border border-port-border divide-y divide-port-border/50">
        {activeApps.map(app => (
          <AppOverrideRow
            key={`${taskType}:${app.id}`}
            app={app}
            taskType={taskType}
            config={config}
            inheritedProviderText={inheritedProviderText}
            providers={providers}
            providersLoaded={providersLoaded}
            override={appOverrides[app.id]}
            onUpdate={onUpdateOverride}
          />
        ))}
      </div>
    </div>
  );
}
