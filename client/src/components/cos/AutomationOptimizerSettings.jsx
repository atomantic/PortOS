import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ExternalLink, Play } from '../icons';
import toast from '../ui/Toast';
import { triggerCosJob } from '../../services/apiAgents.js';
import { useAutomationOptimizer } from '../../hooks/useAutomationOptimizer';
import ConfigRow from './tabs/ConfigRow';
import OptimizerSwitch from './OptimizerSwitch';

export const AUTOMATION_OPTIMIZER_JOB_ID = 'job-automation-optimizer';

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const hourLabel = (hour) => {
  const h = hour % 24;
  const suffix = h < 12 ? 'AM' : 'PM';
  return `${h % 12 === 0 ? 12 : h % 12} ${suffix}`;
};

const SCOPE_NOTES = {
  'not-maintainer': 'Turn on PortOS maintainer to include',
  excluded: 'Skipped',
  included: 'Included',
};

/** The maintainer switch, shared by CoS Config and the PortOS app page. */
export function PortosMaintainerControl({ maintainer, onChange, compact = false }) {
  const inferredNote = maintainer.explicit === null
    ? `Not chosen yet, so it follows whether PortOS has automations on (${maintainer.inferred ? 'it does' : 'it does not'}).`
    : null;
  return (
    <div className={`flex flex-col gap-2 rounded-lg border border-port-border bg-port-card p-3.5 ${compact ? '' : 'sm:flex-row sm:items-center sm:justify-between'}`}>
      <div className="min-w-0">
        <p className="text-sm font-medium text-port-text">PortOS maintainer</p>
        <p className="mt-1 text-xs leading-relaxed text-port-text-muted">
          This install develops PortOS itself. When on, the automation optimizer also tunes PortOS&apos;s own maintenance automations (issue watcher, PR reviewer, claim lanes).
          {inferredNote && <span className="block">{inferredNote}</span>}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {maintainer.explicit !== null && (
          <button type="button" onClick={() => onChange(null)} className="rounded border border-port-border px-2 py-1 text-xs text-gray-400 hover:text-white pointer-coarse:min-h-11">
            Use automatic
          </button>
        )}
        <OptimizerSwitch checked={maintainer.effective} onChange={onChange} label="PortOS maintainer" />
      </div>
    </div>
  );
}

function RunWindowControl({ runWindow, onChange }) {
  const startId = useId();
  const endId = useId();
  const anyHour = !runWindow;
  return (
    <div className="flex min-h-24 flex-col justify-between gap-3 rounded-lg border border-port-border bg-port-card p-3.5">
      <div>
        <p className="text-sm font-medium text-port-text">Allowed hours</p>
        <p className="mt-1 text-xs leading-relaxed text-port-text-muted">Optimized automations launch only inside this window, in your timezone. Overnight windows wrap.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          type="button"
          onClick={() => onChange(anyHour ? { startHour: 8, endHour: 22 } : null)}
          aria-pressed={anyHour}
          className={`rounded border px-2.5 py-1.5 pointer-coarse:min-h-11 ${anyHour ? 'border-port-accent bg-port-accent/15 text-port-accent' : 'border-port-border text-gray-400 hover:text-white'}`}
        >
          Any hour
        </button>
        {!anyHour && (
          <>
            <label htmlFor={startId} className="sr-only">From</label>
            <select id={startId} value={runWindow.startHour} onChange={event => onChange({ ...runWindow, startHour: Number(event.target.value) })} className="rounded border border-port-border bg-port-bg px-2 py-1.5 text-port-text">
              {HOURS.map(hour => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
            </select>
            <span className="text-port-text-muted">to</span>
            <label htmlFor={endId} className="sr-only">Until</label>
            <select id={endId} value={runWindow.endHour} onChange={event => onChange({ ...runWindow, endHour: Number(event.target.value) })} className="rounded border border-port-border bg-port-bg px-2 py-1.5 text-port-text">
              {HOURS.map(hour => hour + 1).map(hour => <option key={hour} value={hour} disabled={hour % 24 === runWindow.startHour}>{hourLabel(hour)}</option>)}
            </select>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Automation optimizer settings: maintainer role, how plans land, allowed hours, overlap
 * avoidance, and which managed apps the optimizer may tune.
 */
export default function AutomationOptimizerSettings() {
  const { state, loading, error, saveSettings } = useAutomationOptimizer();
  const [running, setRunning] = useState(false);

  if (loading && !state) return <p role="status" className="text-xs text-port-text-muted">Loading optimizer settings…</p>;
  if (!state) return <p role="status" className="text-xs text-port-error">Optimizer settings could not load{error ? `: ${error}` : ''}.</p>;

  const { settings, maintainer, apps } = state;
  const excluded = new Set(settings.excludedAppIds);
  const toggleApp = (app, include) => {
    const next = include ? settings.excludedAppIds.filter(id => id !== app.id) : [...settings.excludedAppIds, app.id];
    saveSettings({ excludedAppIds: next }, `${app.name} ${include ? 'included' : 'skipped'}`);
  };
  const runNow = async () => {
    setRunning(true);
    const ok = await triggerCosJob(AUTOMATION_OPTIMIZER_JOB_ID, { silent: true }).then(() => true).catch(err => {
      toast.error(err.message);
      return false;
    });
    setRunning(false);
    if (ok) toast.success('Automation optimizer queued');
  };

  return (
    <div className="space-y-3">
      <PortosMaintainerControl
        maintainer={maintainer}
        onChange={value => saveSettings({ portosMaintainer: value }, value === null ? 'Maintainer role follows PortOS automations' : `PortOS maintainer ${value ? 'on' : 'off'}`)}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <ConfigRow
          label="Hold changes for my review"
          description="Off: the optimizer applies its plan and you can revert any run. On: each plan waits on the Timeline for you to apply."
          type="checkbox"
          inputValue={settings.applyMode === 'review'}
          onChange={value => saveSettings({ applyMode: value ? 'review' : 'auto' })}
        />
        <RunWindowControl runWindow={settings.runWindow} onChange={value => saveSettings({ runWindow: value })} />
        <ConfigRow label="Weekdays only" description="Optimized automations never launch on Saturday or Sunday." type="checkbox" inputValue={settings.weekdaysOnly} onChange={value => saveSettings({ weekdaysOnly: value })} />
        <ConfigRow label="Avoid agent overlap" description="Stagger launches so agents start apart from each other and from System tasks." type="checkbox" inputValue={settings.avoidOverlap} onChange={value => saveSettings({ avoidOverlap: value })} />
        {settings.avoidOverlap && (
          <ConfigRow label="Minimum gap" description="Minutes between agent launches." type="number" suffix="min" min={0} max={240} step={5} inputValue={settings.minGapMinutes} onChange={value => saveSettings({ minGapMinutes: value })} />
        )}
      </div>

      <div className="rounded-lg border border-port-border bg-port-card">
        <div className="border-b border-port-border px-3.5 py-2.5">
          <p className="text-sm font-medium text-port-text">Apps the optimizer tunes</p>
          <p className="mt-0.5 text-xs text-port-text-muted">{apps.filter(app => app.included).length} of {apps.length} included. A skipped app keeps its schedules exactly as you set them.</p>
        </div>
        <ul className="divide-y divide-port-border/60">
          {apps.map(app => (
            <li key={app.id} className="flex items-center justify-between gap-3 px-3.5 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm text-port-text">{app.name}</p>
                <p className="text-[11px] text-port-text-muted">{SCOPE_NOTES[app.reason] || app.reason}</p>
              </div>
              {app.isPortos ? (
                <OptimizerSwitch checked={app.included} disabled={!maintainer.effective} onChange={value => toggleApp(app, value)} label={`Include ${app.name}`} />
              ) : (
                <OptimizerSwitch checked={!excluded.has(app.id)} onChange={value => toggleApp(app, value)} label={`Include ${app.name}`} />
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={runNow} disabled={running} className="inline-flex items-center gap-1.5 rounded-lg border border-port-accent/40 bg-port-accent/15 px-3 py-1.5 text-xs font-medium text-port-accent hover:bg-port-accent/25 disabled:opacity-50 pointer-coarse:min-h-11">
          <Play size={13} aria-hidden="true" /> {running ? 'Queuing…' : 'Run optimizer now'}
        </button>
        <Link to="/cos/jobs" className="inline-flex items-center gap-1 text-xs font-medium text-port-accent hover:underline">
          Schedule it in System Tasks <ExternalLink size={13} aria-hidden="true" />
        </Link>
        <Link to="/cos/schedule/timeline" className="inline-flex items-center gap-1 text-xs font-medium text-port-accent hover:underline">
          Review changes on the Timeline <ExternalLink size={13} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
