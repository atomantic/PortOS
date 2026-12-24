// One app's agent options for a scheduled task: what its next run does, and what a
// click stores. The Automation tab and the Schedule page's per-app rows both use it.
import { resolveAppTaskDelivery } from '../../../../server/lib/cos/appTaskDelivery.js';
import { AGENT_OPTIONS } from './constants';
import { FILE_ISSUES_MANAGED_FIELDS, fileIssuesEffective, filesIssuesOnly, managedAgentOptionsFor } from './tabs/schedule/scheduleConstants';

const PARTNER = { useWorktree: 'openPR', openPR: 'useWorktree' };

/** What a run does with these per-app choices; an absent key is off. A stored null is no choice, as on the server. */
export function taskRunOptions(config, own = null, app = {}) {
  const run = {};
  for (const { field } of AGENT_OPTIONS) {
    const ownValue = config.managedAgentOptions?.includes(field) ? undefined : own?.[field];
    const value = [ownValue, config.taskMetadata?.[field]].find((choice) => typeof choice === 'boolean');
    if (value !== undefined) run[field] = value;
  }
  Object.assign(run, resolveAppTaskDelivery(run, app));
  if (config.doWorkRequiresWorktree) run.useWorktree = true;
  if (filesIssuesOnly(config, own)) for (const field of FILE_ISSUES_MANAGED_FIELDS) run[field] = false;
  return run;
}

/** "File issues only" and each agent option as `{ on, own, managed, state }`; `state` is the text the switch shows. */
export function appTaskOptions(config, overrideMetadata, app) {
  const run = taskRunOptions(config, overrideMetadata, app);
  const mode = { fileIssues: overrideMetadata?.fileIssues };
  const inherited = taskRunOptions(config, mode, app);
  const scheduled = taskRunOptions(config, mode);
  const managed = managedAgentOptionsFor(config, overrideMetadata);
  // A task-managed "File issues only" ignores the app's override, as the server does.
  const fileIssuesLocked = managed.includes('fileIssues');
  const describe = ({ on, own, locked = false, fromApp = false, note = '' }) => ({
    on,
    own,
    managed: locked,
    state: locked ? 'managed by task'
      : `${on ? 'on' : 'off'} (${own ? 'app override' : fromApp ? 'app default' : 'inherited from schedule'}${note})`,
  });
  return {
    fileIssues: describe({
      on: fileIssuesLocked ? fileIssuesEffective(config) : fileIssuesEffective(config, overrideMetadata),
      own: !fileIssuesLocked && overrideMetadata?.fileIssues !== undefined,
      locked: fileIssuesLocked,
    }),
    ...Object.fromEntries(AGENT_OPTIONS.map(({ field }) => {
      const on = run[field] === true;
      return [field, describe({
        on,
        // The other half of a worktree/PR pair can decide this one, so compare as well.
        own: typeof overrideMetadata?.[field] === 'boolean' || on !== (inherited[field] === true),
        locked: managed.includes(field),
        fromApp: on !== (scheduled[field] === true),
        note: on && PARTNER[field] && config.filesToTracker ? ', only when the tracker is PLAN.md' : '',
      })];
    })),
  };
}

/**
 * A task whose run only reads the app. The server stamps its delivery off, so the
 * switches it fixes say why. Read from the managed list and the stored flag, not a task name.
 */
export const isReadOnlyTask = (config) =>
  config?.managedAgentOptions?.includes('readOnly') === true && config.taskMetadata?.readOnly === true;

/**
 * The visible reason a read-only task's switches are off, for the per-app row. Null for
 * every other task, including one that only fixes some switches.
 */
export function readOnlyManagedNote(config, options) {
  if (!isReadOnlyTask(config)) return null;
  const labels = [
    ...(options.fileIssues.managed ? ['File issues only'] : []),
    ...AGENT_OPTIONS.filter(({ field }) => options[field].managed).map(({ label }) => label),
  ];
  if (labels.length === 0) return null;
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels[0];
  return `This task only reads the app, so ${list} ${labels.length > 1 ? 'are' : 'is'} always off.`;
}

/** Flip what the app's next run does for one option. Returns null when nothing is overridden. */
export function toggleAppTaskOption(config, overrideMetadata, app, field) {
  const next = { ...overrideMetadata };
  const wanted = taskRunOptions(config, next, app)[field] !== true;
  const partner = PARTNER[field];
  const settled = () => (taskRunOptions(config, next, app)[field] === true) === wanted;
  delete next[field];
  // A PR needs a worktree, so the app's own opposite choice cannot stay.
  if (partner && next[partner] === !wanted && wanted === (field === 'openPR')) delete next[partner];
  if (!settled()) next[field] = wanted;
  // A PR that the schedule asks for would bring the worktree back.
  if (!settled()) next[partner] = wanted;
  return Object.keys(next).length ? next : null;
}

/**
 * Turn "File issues only" on or off for one app. Turning it off also removes the
 * no-code values that turning it on stored, so worktree, PR and /simplify follow
 * the schedule again. Returns null when nothing is overridden.
 */
export function toggleAppFileIssues(config, overrideMetadata) {
  const next = { ...overrideMetadata };
  for (const field of ['fileIssues', ...FILE_ISSUES_MANAGED_FIELDS]) delete next[field];
  const inherited = fileIssuesEffective(config);
  if (fileIssuesEffective(config, overrideMetadata)) {
    if (inherited) next.fileIssues = false;
  } else if (!inherited) {
    Object.assign(next, { fileIssues: true, useWorktree: false, openPR: false, simplify: false });
  }
  return Object.keys(next).length ? next : null;
}
