import { Link } from '../../lib/router/index.js';
import { useAutomationOptimizer } from '../../hooks/useAutomationOptimizer';
import { PortosMaintainerControl } from '../cos/AutomationOptimizerSettings';
import OptimizerSwitch from '../cos/OptimizerSwitch';

/**
 * Per-app automation optimizer controls on an app's Overview: the PortOS app shows the maintainer
 * role (which decides whether its maintenance automations are tuned at all), every app shows
 * whether the optimizer may reschedule it.
 */
export default function AppAutomationOptimizerCard({ app }) {
  const { state, saveSettings } = useAutomationOptimizer();
  if (!state) return null;
  const { settings, maintainer, apps } = state;
  const scope = apps.find(entry => entry.id === app.id);
  if (!scope) return null;
  const excluded = settings.excludedAppIds.includes(app.id);
  const setIncluded = (include) => saveSettings(
    { excludedAppIds: include ? settings.excludedAppIds.filter(id => id !== app.id) : [...settings.excludedAppIds, app.id] },
    `${app.name} ${include ? 'included in' : 'skipped by'} the automation optimizer`
  );

  return (
    <div className="space-y-2 border-t border-port-border pt-4">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-white">Automation optimizer</h2>
        <Link to="/cos/config" className="text-xs text-port-accent hover:underline">All settings</Link>
      </div>
      {scope.isPortos && (
        <PortosMaintainerControl
          compact
          maintainer={maintainer}
          onChange={value => saveSettings({ portosMaintainer: value }, value === null ? 'Maintainer role follows PortOS automations' : `PortOS maintainer ${value ? 'on' : 'off'}`)}
        />
      )}
      <div className="flex items-center justify-between gap-3 rounded-lg border border-port-border bg-port-card p-3.5">
        <div className="min-w-0">
          <p className="text-sm text-port-text">Let the optimizer tune this app</p>
          <p className="mt-0.5 text-xs text-port-text-muted">
            {scope.isPortos && !maintainer.effective
              ? 'Only a PortOS maintainer tunes PortOS automations.'
              : 'It may enable, disable and reschedule this app’s automations by need. Off keeps your schedules as set.'}
          </p>
        </div>
        <OptimizerSwitch
          checked={scope.isPortos ? scope.included : !excluded}
          disabled={scope.isPortos && !maintainer.effective}
          onChange={setIncluded}
          label={`Let the optimizer tune ${app.name}`}
        />
      </div>
    </div>
  );
}
