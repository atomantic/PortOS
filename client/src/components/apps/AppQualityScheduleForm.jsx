import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { WEEKDAYS } from '../../lib/cronHelpers';
import { applyAppQualitySchedule, getAppQualitySchedule, previewAppQualitySchedule } from '../../services/apiApps';
import FormField from '../ui/FormField';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import toast from '../ui/Toast';

// The planner lays the week out Monday-first, so the preview reads in the same
// order; WEEKDAYS itself is cron's Sunday-first numbering.
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const hourLabel = hour => `${String(hour).padStart(2, '0')}:00`;

// Display copy for the drain types the server offers. An id with no entry here
// still renders — as itself — so adding a drain type server-side is not a
// broken option in the browser.
const CLAIM_TASK_LABELS = {
  'claim-work': 'Claim work (routes to this app’s tracker)',
  'claim-issue': 'Claim issue (GitHub/GitLab)',
  'plan-task': 'Plan task (PLAN.md)',
};

// How long an edited control sits still before the form asks for a new plan.
// The planner is read-only, but each preview is a repository scan and a
// database read, and walking a 24-option hour select fires a change per step.
const PREVIEW_DEBOUNCE_MS = 300;

const selectClass = 'block w-full bg-port-bg border border-port-border rounded p-2 pointer-coarse:min-h-11';

const clampChecksPerDay = (options, selectedCount) => (
  options?.checksPerDay != null && options.checksPerDay < Math.ceil(selectedCount / 7)
    ? { ...options, checksPerDay: null }
    : options
);

/**
 * Schedule every applicable quality check for one app in a single form.
 *
 * The user picks WHAT (which checks, filing issues or implementing fixes) and
 * roughly HOW OFTEN; the server picks the actual hours, spreading the checks
 * across all seven days and keeping them out of the windows the app's other
 * scheduled jobs already occupy. Nothing is written until Apply.
 */
export default function AppQualityScheduleForm({ app }) {
  // Scopes the per-check checkbox ids, which are otherwise page-global.
  const fieldPrefix = useId();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(null);
  const [modes, setModes] = useState({});
  const [options, setOptions] = useState(null);
  // Whether the app has a saved schedule the form was seeded from. Tracked here
  // because previews (which carry the form's own state) never repeat the flag.
  const [hasSaved, setHasSaved] = useState(false);
  // The last loaded-or-applied {selected, modes, options}; the form is dirty
  // when it drifts from this. Null until the first seed.
  const [baseline, setBaseline] = useState(null);
  // Bumping this re-runs the load effect, which is how the failure state retries.
  const [reloadToken, setReloadToken] = useState(0);
  // True while the form describes something the rendered plan does not yet.
  // Apply gates on it: the grid and the button label read the LAST plan, so
  // applying mid-debounce would write a selection the user never saw previewed.
  const [planStale, setPlanStale] = useState(false);
  // True only while a re-plan (debounce or preview request) is actively running.
  const [replanning, setReplanning] = useState(false);
  // True when the latest preview attempt failed, keeping planStale true without
  // falsely claiming a re-plan is still in flight.
  const [previewFailed, setPreviewFailed] = useState(false);
  // Bumping this re-runs the preview effect to retry a failed re-plan.
  const [previewToken, setPreviewToken] = useState(0);
  // The initial GET already carries the plan for the untouched form, so the
  // first run of the preview effect has nothing to ask for.
  const untouched = useRef(true);
  // Only a preview issued after the newest edit may land; an older in-flight
  // one would repaint the grid with a plan the form no longer describes.
  const revision = useRef(0);

  // The response already carries the plan for the form it seeds, so the preview
  // effect is told to skip its next run.
  const seedForm = (response, { keepBaseline = false } = {}) => {
    const nextSelected = response.selectedTaskTypes ?? response.plan.slots.map(slot => slot.taskType);
    untouched.current = true;
    setData(response);
    setHasSaved(Boolean(response.hasExistingSchedule));
    setSelected(nextSelected);
    const nextModes = response.selectedFileIssuesByType ?? Object.fromEntries(response.plan.slots.map(slot => [slot.taskType, slot.fileIssues]));
    const nextOptions = clampChecksPerDay(response.plan.options, nextSelected.length);
    // Reset-to-defaults keeps the saved baseline so the replaced schedule stays
    // dirty until Apply persists it.
    if (!keepBaseline) setBaseline({ selected: nextSelected, modes: nextModes, options: nextOptions });
    setModes(nextModes);
    setOptions(nextOptions);
  };

  useEffect(() => {
    let live = true;
    // Reset first: a different app must never render the previous app's plan,
    // nor let Apply write the previous app's selection onto this one. The
    // parent currently remounts us on `app.id`, but that invariant lives two
    // files away — the guard belongs here (client/src/AGENTS.md).
    setData(null);
    setSelected(null);
    setOptions(null);
    setModes({});
    setHasSaved(false);
    setBaseline(null);
    setError('');
    setPlanStale(false);
    setReplanning(false);
    setPreviewFailed(false);
    untouched.current = true;
    revision.current += 1;
    getAppQualitySchedule(app.id)
      .then(response => {
        if (!live) return;
        seedForm(response);
      })
      .catch(err => live && setError(err.message || 'Could not load the quality schedule'));
    return () => { live = false; };
  }, [app.id, reloadToken]);

  // `options` always comes from the server's own resolved bag, so every field
  // the schema accepts is already present — no client-side default ladder.
  const body = useCallback(() => ({ taskTypes: selected || [], fileIssuesByType: modes, ...options }), [selected, modes, options]);

  // Re-plan after the form settles. The endpoint writes nothing, so the only
  // cost of an extra round trip is the scan behind it — which the debounce and
  // the untouched-first-render guard are there to avoid paying needlessly.
  useEffect(() => {
    if (!selected || !options) return undefined;
    if (untouched.current) { untouched.current = false; return undefined; }
    const mine = ++revision.current;
    setPlanStale(true);
    setReplanning(true);
    setPreviewFailed(false);
    setError('');
    const timer = setTimeout(() => {
      previewAppQualitySchedule(app.id, body())
        .then(response => {
          if (mine !== revision.current) return;
          setData(response);
          setError('');
          setPlanStale(false);
          setReplanning(false);
          setPreviewFailed(false);
        })
        .catch(err => {
          if (mine !== revision.current) return;
          setError(err.message || 'Could not re-plan the schedule');
          // Still stale — the shown plan does not describe the form, and Apply
          // must stay shut rather than write something never previewed.
          setPlanStale(true);
          setReplanning(false);
          setPreviewFailed(true);
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // `data` is deliberately NOT a dependency — this effect writes it, so
    // depending on it would re-plan forever. `body` closes over every field the
    // plan actually reads.
  }, [app.id, selected, options, body, previewToken]);

  const apply = async () => {
    setBusy(true);
    const result = await applyAppQualitySchedule(app.id, body()).catch(err => ({ failure: err }));
    setBusy(false);
    if (result?.failure) return toast.error(result.failure.message || 'Could not save the quality schedule');
    setData(result);
    setBaseline({ selected, modes, options });
    setHasSaved(true);
    const count = result.plan.slots.length;
    toast.success(`Scheduled ${count} quality ${count === 1 ? 'check' : 'checks'} across the week`);
  };

  const resetToDefaults = async () => {
    setBusy(true);
    // The app-change effect bumps this too, so a reset for the previous app
    // that resolves after a switch is dropped instead of repainting the form.
    const mine = ++revision.current;
    const result = await getAppQualitySchedule(app.id, { defaults: true, silent: true }).catch(err => ({ failure: err }));
    if (mine !== revision.current) return;
    setBusy(false);
    if (result?.failure) return toast.error(result.failure.message || 'Could not load the default schedule');
    setError('');
    setPlanStale(false);
    setReplanning(false);
    setPreviewFailed(false);
    seedForm(result, { keepBaseline: true });
  };

  const isDirty = !!baseline && !!selected && !!options
    && JSON.stringify({ selected, modes, options }) !== JSON.stringify(baseline);
  const guard = useUnsavedChangesGuard(isDirty && !busy, { searchParam: 'qualityPanel' });
  const discard = () => {
    untouched.current = true;
    setSelected(baseline.selected);
    setModes(baseline.modes);
    setOptions(baseline.options);
    guard.proceed();
  };

  if (error && !data) return <section aria-label="Weekly quality schedule">
    <h3 className="sr-only">Weekly quality schedule</h3>
    <p role="alert" className="text-sm text-port-error">{error}</p>
    <button type="button" onClick={() => { setError(''); setReloadToken(token => token + 1); }}
      className="mt-2 px-2.5 py-1 pointer-coarse:min-h-11 rounded border border-port-border text-xs text-port-accent hover:border-port-accent">Try again</button>
  </section>;
  if (!data || !selected || !options) return <p className="text-sm text-gray-400" role="status">Loading the weekly quality schedule…</p>;

  const { plan, checks, capabilities, scanned, complete, busySources, claimTaskTypes = [] } = data;
  const toggle = taskType => {
    const nextSelected = selected.includes(taskType)
      ? selected.filter(type => type !== taskType)
      : [...selected, taskType];
    setSelected(nextSelected);
    setOptions(previous => clampChecksPerDay(previous, nextSelected.length));
  };
  const setOption = (key, value) => setOptions(previous => ({ ...previous, [key]: value }));
  const setMode = (taskType, fileIssues) => setModes(previous => ({ ...previous, [taskType]: fileIssues }));
  // The window cannot wrap past midnight, so moving one end past the other
  // drags the other along — otherwise the server silently collapses the window
  // and the two selects go on describing one it never planned against.
  const setWindow = (key, hour) => setOptions(previous => ({
    ...previous,
    windowStartHour: key === 'windowStartHour' ? hour : Math.min(previous.windowStartHour, hour),
    windowEndHour: key === 'windowEndHour' ? hour : Math.max(previous.windowEndHour, hour),
  }));
  const applicable = checks.filter(check => check.applicable);
  const skipped = checks.filter(check => !check.applicable);
  const byDay = WEEK_ORDER.map(day => ({ day, slots: plan.slots.filter(slot => slot.day === day) })).filter(entry => entry.slots.length);
  const daysUsed = byDay.length;
  // The realized gap, which is not the requested offset whenever a busy hour
  // pushed the drain later. Stating the request here would be a lie exactly
  // when the planner did its job.
  const claimGap = plan.claim?.gapHours?.length
    ? (plan.claim.gapHours.length === 1 ? `${plan.claim.gapHours[0]}h` : `${plan.claim.gapHours[0]}–${plan.claim.gapHours.at(-1)}h`)
    : null;

  return (
    <section aria-label="Weekly quality schedule" className="space-y-3">
      <h3 className="sr-only">Weekly quality schedule</h3>
      <UnsavedChangesConfirm
        guard={guard}
        when={!busy}
        question="Discard your unapplied schedule changes?"
        label="Discard unapplied quality schedule changes"
        onDiscard={discard}
      />
      <p className="text-xs text-gray-400">
        {applicable.length} of {checks.length} checks apply to this repository
        {complete ? '' : ' (scan incomplete, so every check is offered)'}
        {skipped.length > 0 && `; ${skipped.length} skipped`}. {daysUsed === 0 ? 'No checks selected.' : `Spread over ${daysUsed === 7 ? 'all seven days' : `${daysUsed} day${daysUsed === 1 ? '' : 's'}`}, clear of this app’s other scheduled jobs.`}
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
        <FormField label="Checks per day">
          <select className={selectClass} value={options.checksPerDay ?? ''} disabled={busy}
            onChange={event => setOption('checksPerDay', event.target.value === '' ? null : Number(event.target.value))}>
            <option value="">Spread evenly over the week ({plan.checksPerDay} a day)</option>
            {/* Below the floor the SELECTION needs, the planner raises the number
                and says so, so offering those values as if they took effect would
                lie. Keyed on the live selection rather than the realized
                plan.checksPerDay, which a narrow window can clamp BELOW the floor
                — and so the list re-opens as checks are unticked. */}
            {[1, 2, 3, 4, 5, 6].filter(count => count >= Math.ceil(selected.length / 7)).map(count => (
              <option key={count} value={count}>{count} per day</option>
            ))}
          </select>
        </FormField>
        <FormField label="Earliest hour">
          <select className={selectClass} value={options.windowStartHour} disabled={busy}
            onChange={event => setWindow('windowStartHour', Number(event.target.value))}>
            {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </select>
        </FormField>
        <FormField label="Latest hour">
          <select className={selectClass} value={options.windowEndHour} disabled={busy}
            onChange={event => setWindow('windowEndHour', Number(event.target.value))}>
            {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </select>
        </FormField>
        <FormField label="Default delivery">
          {/* Changing the form-wide default clears the per-check overrides —
              otherwise a row the user never touched would keep the old mode.
              "Each check's default" is the shipped answer: `security` and
              `accessibility` declare `defaultFileIssues: false` in the catalog, and forcing them all to
              file issues would silently contradict every other dispatch path. */}
          <select className={selectClass} value={options.fileIssues === null ? 'default' : options.fileIssues ? 'file' : 'fix'} disabled={busy}
            onChange={event => {
              setModes({});
              setOption('fileIssues', event.target.value === 'default' ? null : event.target.value === 'file');
            }}>
            <option value="default">Each check’s default</option>
            <option value="file">Plan and file issues</option>
            <option value="fix">Implement the fix</option>
          </select>
        </FormField>
        <FormField label="Between checks">
          <select className={selectClass} value={options.claimBetween === false ? '' : options.claimTaskType} disabled={busy}
            onChange={event => setOptions(previous => ({
              ...previous,
              claimBetween: event.target.value !== '',
              ...(event.target.value && { claimTaskType: event.target.value }),
            }))}>
            <option value="">Do not run a claim job</option>
            {claimTaskTypes.map(taskType => (
              <option key={taskType} value={taskType}>{CLAIM_TASK_LABELS[taskType] || taskType}</option>
            ))}
          </select>
        </FormField>
        <FormField label="Claim job starts">
          <select className={selectClass} value={options.claimOffsetHours} disabled={busy || options.claimBetween === false}
            onChange={event => setOption('claimOffsetHours', Number(event.target.value))}>
            {[1, 2, 3, 4, 5, 6, 8, 12].map(hours => <option key={hours} value={hours}>{hours}h after each check</option>)}
          </select>
        </FormField>
      </div>

      {plan.warnings.map(warning => <p key={warning} className="text-xs text-port-warning">{warning}</p>)}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-port-error">{error}</p>
          {previewFailed && (
            <button
              type="button"
              onClick={() => { setError(''); setPreviewFailed(false); setPreviewToken(token => token + 1); }}
              className="px-2.5 py-1 pointer-coarse:min-h-11 rounded border border-port-border text-xs text-port-accent hover:border-port-accent"
            >
              Retry preview
            </button>
          )}
        </div>
      )}

      <details className="text-xs text-gray-400">
        <summary className="cursor-pointer text-port-accent">Checks ({selected.length} of {checks.length} selected)</summary>
        <ul className="mt-2 space-y-1">{checks.map(check => (
          <li key={check.taskType} className="flex flex-wrap items-center gap-x-2 gap-y-1 pointer-coarse:min-h-11">
            <input type="checkbox" id={`${fieldPrefix}-${check.taskType}`} className="accent-port-accent pointer-coarse:size-6" disabled={busy}
              checked={selected.includes(check.taskType)} onChange={() => toggle(check.taskType)} />
            <label htmlFor={`${fieldPrefix}-${check.taskType}`} className={check.applicable ? 'text-gray-200' : 'text-gray-500'}>
              {check.label}
            </label>
            {selected.includes(check.taskType) && (
              <select aria-label={`${check.label} delivery`} className="bg-port-bg border border-port-border rounded px-1 py-0.5 pointer-coarse:min-h-11" disabled={busy}
                value={(modes[check.taskType] ?? plan.slots.find(slot => slot.taskType === check.taskType)?.fileIssues ?? true) ? 'file' : 'fix'}
                onChange={event => setMode(check.taskType, event.target.value === 'file')}>
                <option value="file">file issues</option>
                <option value="fix">implement</option>
              </select>
            )}
            {check.reason && <span className="text-gray-500">— {check.reason}</span>}
          </li>
        ))}</ul>
        {complete && <p className="mt-2">
          Detected in this repository: {Object.entries(capabilities).filter(([, present]) => present).map(([name]) => name).join(', ') || 'none'} ({scanned} tracked files scanned).
        </p>}
      </details>

      {!!busySources.length && <details className="text-xs text-gray-400">
        <summary className="cursor-pointer text-port-accent">Planned around {busySources.length} existing job{busySources.length === 1 ? '' : 's'}</summary>
        <ul className="mt-1">{busySources.map(source => (
          <li key={`${source.taskType}-${source.origin}-${source.cron}`}>{source.taskType} · <code>{source.cron}</code></li>
        ))}</ul>
      </details>}

      {!!byDay.length && <div className="overflow-x-auto">
        <table className="w-full text-xs text-left">
          <caption className="sr-only">Planned weekly quality schedule</caption>
          <thead className="text-gray-400"><tr><th scope="col" className="py-1 pr-3">Day</th><th scope="col" className="py-1 pr-3">Checks</th></tr></thead>
          <tbody>{byDay.map(({ day, slots }) => (
            <tr key={day} className="border-t border-port-border align-top">
              <th scope="row" className="py-1.5 pr-3 font-medium whitespace-nowrap">{WEEKDAYS[day].label}</th>
              <td className="py-1.5 pr-3">{slots.map(slot => (
                <span key={slot.taskType} className="inline-block mr-3 whitespace-nowrap">
                  <span className="text-gray-400">{hourLabel(slot.hour)}</span> {slot.label}
                  <span className="text-gray-500"> ({slot.fileIssues ? 'issues' : 'fix'})</span>
                </span>
              ))}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>}

      {plan.claim && <p className="text-xs text-gray-400">
        <code>{plan.claim.taskType}</code> drains the backlog daily at {plan.claim.hours.map(hourLabel).join(', ')}{claimGap && ` — ${claimGap} after each check`}, so the issues an audit files get worked before the next one runs.
      </p>}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={apply} disabled={busy || replanning || planStale || !plan.slots.length}
          className="port-btn port-btn-primary max-w-full whitespace-normal py-2 text-center pointer-coarse:min-h-11">
          {busy ? 'Applying…' : replanning ? 'Re-planning…' : `Apply schedule (${plan.slots.length} check${plan.slots.length === 1 ? '' : 's'}${plan.claim ? ' + claim job' : ''})`}
        </button>
        {hasSaved && <button type="button" onClick={resetToDefaults} disabled={busy}
          className="px-3 py-2 pointer-coarse:min-h-11 rounded border border-port-border text-sm disabled:opacity-50">Reset to defaults</button>}
        <Link to="/cos/schedule" className="text-xs text-port-accent hover:underline">Review on the Schedule page</Link>
      </div>
      <p className="text-xs text-gray-500">
        Apply enables the selected checks (and the chosen claim job, if set) and disables unselected checks and any claim job this planner replaced. Other task types are untouched.
      </p>
    </section>
  );
}
