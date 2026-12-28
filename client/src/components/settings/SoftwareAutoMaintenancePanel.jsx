import { useState } from 'react';
import { Bot, Check, ChevronRight, Clock, Loader } from '../icons';
import toast from '../ui/Toast';
import Pill from '../ui/Pill';
import ToggleSwitch from '../ToggleSwitch';
import { getSoftwareAutoMaintenanceStatus, patchSettingsSlice } from '../../services/apiSystem.js';
import { useSaveQueue } from '../../hooks/useSaveQueue';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatDateTime, timeAgo } from '../../lib/formatters';
import { commitOnEnter } from '../../lib/a11yKeyboard.js';

const STATUS_EVENTS = ['software:auto-maintenance:changed', 'software:changed', 'system:activity'];

const SKIP_LABELS = {
  cooldown: 'Waiting out the minimum interval',
  busy: 'Waiting for the system to go idle',
  'no-categories-enabled': 'No maintenance categories enabled',
  'up-to-date': 'Everything enabled is current',
  'harness-busy': 'Skipped a harness with an active agent',
  'splash-busy': 'Skipped Splash while it was busy',
  'activity-unknown': 'Could not read the activity snapshot',
  'launch-failed': 'The last automatic run failed',
  'runtime-persistence-unavailable': 'Could not save maintenance state',
};

const CATEGORIES = [
  {
    key: 'autoRepairHomebrewFallout',
    homebrew: true,
    label: 'Auto-repair Homebrew fallout',
    hint: 'Runs Homebrew repair when background checks detect broken pgvector or pyenv Python (60m retry cooldown).',
  },
  {
    key: 'upgradeSafeHomebrewFormulae',
    homebrew: true,
    label: 'Upgrade safe Homebrew formulae',
    hint: 'Upgrades only low-risk (safe) Homebrew formulae and runs post-upgrade checks — never breaking, caution, pinned, or casks.',
  },
  {
    key: 'updateYtDlp',
    homebrew: false,
    label: 'Update yt-dlp',
    hint: 'Use for standalone installs or to keep just yt-dlp current. Safe Homebrew upgrades already cover eligible Homebrew installs.',
  },
  {
    key: 'updateHarnesses',
    homebrew: false,
    label: 'Update coding-agent harnesses',
    hint: 'Updates installed, enabled CLI harnesses when no active agent is running on that harness.',
  },
  {
    key: 'updateSplash',
    splash: true,
    label: 'Update Splash runtime',
    hint: 'Updates the PortOS-managed Splash runtime when not in use, stopping and restarting it automatically if it was running.',
  },
];

/**
 * Collapsible "Automatic maintenance" settings panel for Settings › Software.
 * Default-off capability grants (ETHOS.md §4): master toggle and every category
 * toggle default to false, never make LLM calls, and never restart PortOS.
 */
export default function SoftwareAutoMaintenancePanel() {
  const { data: status, refetch, updateData } = useSocketResource(
    () => getSoftwareAutoMaintenanceStatus({ silent: true }),
    { events: STATUS_EVENTS },
  );
  const config = status?.config;
  const runtime = status?.runtime;
  const activity = status?.activity;
  const homebrewSupported = status?.platform?.homebrewSupported === true;
  const splashSupported = status?.platform?.splashSupported === true;
  const bounds = status?.bounds?.minIntervalHours || { min: 6, max: 168 };
  const [expanded, setExpanded] = useState(false);
  // The hours as typed; null outside an edit, so an update from the server never replaces a half-typed value.
  const [typedHours, setTypedHours] = useState(null);
  const { value: draft, save, saving } = useSaveQueue(config, async (patch, current) => {
    const next = { ...current, ...patch };
    const saved = await patchSettingsSlice('softwareAutoMaintenance', next, { silent: true }).catch((err) => {
      toast.error(`Could not save automatic maintenance: ${err.message}`);
      return null;
    });
    if (!saved) return null;
    const stored = saved.softwareAutoMaintenance || next;
    updateData((previous) => ({ ...previous, config: stored }));
    refetch();
    return stored;
  });

  if (!draft) return null;

  const visibleCategories = CATEGORIES.filter(
    (category) => (!category.homebrew || homebrewSupported) && (!category.splash || splashSupported),
  );
  const enabledCategoryCount = visibleCategories.filter((category) => draft[category.key]).length;
  const blockers = activity?.blockers || [];
  const skip = runtime?.lastSkip;

  return (
    <section className="rounded-lg border border-port-border bg-port-card">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-port-bg/40 focus:outline-hidden focus-visible:ring-1 focus-visible:ring-port-accent"
      >
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium uppercase tracking-wide text-port-text/85">
          <ChevronRight size={14} className={`shrink-0 text-port-text-muted transition-transform ${expanded ? 'rotate-90' : ''}`} />
          <Clock size={14} className="shrink-0 text-port-accent" />
          <span>Automatic maintenance</span>
          <Pill tone={draft.enabled ? 'accent' : 'muted'} size="xs">
            {draft.enabled ? `On · ${enabledCategoryCount} active` : 'Off'}
          </Pill>
        </span>
        <span className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
          {draft.enabled && activity ? (
            activity.idle
              ? <span className="text-port-success">Idle</span>
              : <span className="text-port-warning">Busy ({blockers.length})</span>
          ) : null}
          {runtime?.lastRunAt ? <span>Last run {timeAgo(runtime.lastRunAt)}</span> : null}
          {saving ? <Loader size={12} className="animate-spin text-port-accent" /> : null}
        </span>
      </button>

      {expanded && (
        <div className="space-y-4 border-t border-port-border px-3 py-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <p className="min-w-0 flex-1 text-xs text-port-text-muted break-words">
              Runs selected non-restarting software updates automatically only when PortOS is idle.
              Never restarts PortOS (Node.js / pm2) and never calls an AI provider.
            </p>
            <ToggleSwitch
              ariaLabel="Automatic maintenance"
              size="sm"
              enabled={draft.enabled}
              onChange={() => save(() => ({ enabled: !draft.enabled }))}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-port-text/85">
            <label htmlFor="software-auto-maintenance-interval">Minimum interval</label>
            <input
              id="software-auto-maintenance-interval"
              type="number"
              min={bounds.min}
              max={bounds.max}
              value={typedHours ?? draft.minIntervalHours}
              onChange={(e) => setTypedHours(Number(e.target.value))}
              onKeyDown={commitOnEnter}
              onBlur={(e) => {
                const hours = Math.min(bounds.max, Math.max(bounds.min, Number(e.target.value) || bounds.min));
                setTypedHours(null);
                if (hours !== draft.minIntervalHours) save(() => ({ minIntervalHours: hours }));
              }}
              className="min-h-[32px] w-20 rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text"
            />
            <span className="text-port-text-muted">hours between regular maintenance checks ({bounds.min}–{bounds.max}h).</span>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-port-text-muted">Categories</legend>
            <div className="grid grid-cols-1 gap-2 @2xl/software:grid-cols-2">
              {visibleCategories.map((category) => {
                const inputId = `software-auto-maintenance-${category.key}`;
                return (
                  <label
                    key={category.key}
                    htmlFor={inputId}
                    className={`flex cursor-pointer items-start gap-2 rounded border p-2.5 text-xs ${draft[category.key] ? 'border-port-accent/50 bg-port-accent/5' : 'border-port-border bg-port-bg'}`}
                  >
                    <input
                      id={inputId}
                      type="checkbox"
                      checked={Boolean(draft[category.key])}
                      onChange={(e) => { const { checked } = e.target; save(() => ({ [category.key]: checked })); }}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-port-accent"
                    />
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block font-medium text-port-text/85">{category.label}</span>
                      <span className="block text-port-text-muted break-words">{category.hint}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="space-y-1.5 rounded border border-port-border bg-port-bg p-2.5 text-xs">
            <div className="uppercase tracking-wide text-port-text-muted">Status</div>
            {draft.enabled && activity ? (
              <div className="flex items-start gap-2">
                {activity.idle
                  ? <><Check size={13} className="mt-0.5 shrink-0 text-port-success" /><span className="text-port-text/85">System is idle.</span></>
                  : <><Bot size={13} className="mt-0.5 shrink-0 text-port-warning" /><span className="min-w-0 break-words text-port-text/85">Busy: {blockers.map((b) => b.label).join(', ')}.</span></>}
              </div>
            ) : (
              <p className="text-port-text-muted">Automatic maintenance is off.</p>
            )}
            {draft.enabled && skip ? (
              <p className="text-port-text-muted break-words">
                {SKIP_LABELS[skip.reason] || skip.reason}
                {skip.detail ? ` — ${skip.detail}` : ''}
                {skip.at ? ` (${timeAgo(skip.at)})` : ''}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-port-text-muted">
              <span>
                {runtime?.lastRunAt
                  ? `Last run: ${formatDateTime(runtime.lastRunAt)}`
                  : 'Last run: never'}
              </span>
              {runtime?.lastRepairRunAt ? (
                <span>Last fallout repair: {formatDateTime(runtime.lastRepairRunAt)}</span>
              ) : null}
              {draft.enabled && status?.nextRunAt ? (
                <span>Next window: {formatDateTime(status.nextRunAt)}</span>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
