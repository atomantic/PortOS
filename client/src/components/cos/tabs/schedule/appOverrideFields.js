// The per-app choices of a scheduled task that are one pick from a list, and the
// short text for everything an app changes. The row's summary and its open form
// both read these, so they cannot name a setting differently.
import {
  AGENT_OPTIONS,
  BRANCHES_PER_AGENT_DEFAULT, BRANCHES_PER_AGENT_OPTIONS, BRANCHES_PER_AGENT_TASK_TYPES,
  CLAIM_PR_COMPLETION_OPTIONS, TASK_PR_COMPLETION_OPTIONS, pinnedPrCompletion, prCompletionOption, resolveAppPrCompletion,
  DEPFREE_MODE_OPTIONS, DEPFREE_MODE_TASK_TYPES, depfreeModeOption,
  ISSUE_AUTHOR_FILTER_OPTIONS, ISSUE_AUTHOR_FILTER_TASK_TYPES,
  SWARM_COUNT_OPTIONS, SWARM_TASK_TYPES,
} from '../../constants';
import { describeCron, isCronExpression } from '../../../../lib/cronHelpers';
import { providerModelLabel } from '../../../../lib/providers/providerAssignments';
import { cadenceLabel, FILE_ISSUES_DESCRIPTION, INTERVAL_LABELS } from './scheduleConstants';

const labelOf = (options, value) => options.find((option) => option.value === value)?.label;

/** The on/off options a person can change for this app. One the task decides itself is left out. */
export const agentToggleFields = (config, options) => [
  ...(config.fileIssuesCapable ? [{ field: 'fileIssues', label: 'File issues only', description: FILE_ISSUES_DESCRIPTION }] : []),
  ...AGENT_OPTIONS,
].filter(({ field }) => !options[field].managed);

/** The task's own cadence, as the "Default" choice names it. */
export const defaultScheduleLabel = (config) =>
  (config.type === 'cron' && describeCron(config.cronExpression)) || cadenceLabel(config);

/**
 * The list choices that apply to this task as `{ field, label, value, defaultLabel, options }`.
 * `value` is '' while the app follows the task's own setting.
 */
export function overrideSelectFields({ taskType, config, app, metadata, opensPR }) {
  const shared = config.taskMetadata;
  const claimFlow = !!shared?.claimFlow || ISSUE_AUTHOR_FILTER_TASK_TYPES.has(taskType);
  return [
    (opensPR || claimFlow) && {
      field: 'prCompletion',
      label: 'After opening a PR',
      value: pinnedPrCompletion(metadata),
      defaultLabel: prCompletionOption(pinnedPrCompletion(shared) || (claimFlow && resolveAppPrCompletion(app, { claimFlow })))?.label || 'app default',
      options: claimFlow ? CLAIM_PR_COMPLETION_OPTIONS : TASK_PR_COMPLETION_OPTIONS,
    },
    ISSUE_AUTHOR_FILTER_TASK_TYPES.has(taskType) && {
      field: 'issueAuthorFilter',
      label: 'Whose issues',
      value: metadata?.issueAuthorFilter || '',
      defaultLabel: labelOf(ISSUE_AUTHOR_FILTER_OPTIONS, shared?.issueAuthorFilter || 'self'),
      options: ISSUE_AUTHOR_FILTER_OPTIONS,
    },
    // A stored 0 turns the swarm off for this app, so only an absent count is "Default".
    SWARM_TASK_TYPES.has(taskType) && {
      field: 'swarmCount',
      label: 'Issues at once',
      value: metadata?.swarmCount ?? '',
      defaultLabel: labelOf(SWARM_COUNT_OPTIONS, shared?.swarmCount || 0),
      options: SWARM_COUNT_OPTIONS,
    },
    BRANCHES_PER_AGENT_TASK_TYPES.has(taskType) && {
      field: 'branchesPerAgent',
      label: 'Branches per agent',
      value: metadata?.branchesPerAgent ?? '',
      defaultLabel: labelOf(BRANCHES_PER_AGENT_OPTIONS, shared?.branchesPerAgent || BRANCHES_PER_AGENT_DEFAULT),
      options: BRANCHES_PER_AGENT_OPTIONS,
    },
    DEPFREE_MODE_TASK_TYPES.has(taskType) && {
      field: 'depfreeMode',
      label: 'Removal bar',
      value: metadata?.depfreeMode ?? '',
      defaultLabel: depfreeModeOption(shared?.depfreeMode)?.label,
      options: DEPFREE_MODE_OPTIONS,
    },
  ].filter(Boolean);
}

/** What this app changes from the task's own settings, one short phrase each. Empty when it follows them all. */
export function describeAppChanges({ taskType, config, override, options, selectFields, providers }) {
  const { interval, providerId, model, taskMetadata } = override || {};
  const labels = ISSUE_AUTHOR_FILTER_TASK_TYPES.has(taskType) ? taskMetadata?.issueExcludeLabels : null;
  return [
    interval && (isCronExpression(interval) ? describeCron(interval) : INTERVAL_LABELS[interval] || interval),
    (providerId || model) && providerModelLabel(providers || [], providerId, model),
    ...selectFields.map(({ options: choices, value }) => value !== '' && (labelOf(choices, value) ?? String(value))),
    Array.isArray(labels) && (labels.length ? `Skips ${labels.join(', ')}` : 'Skips no labels'),
    ...agentToggleFields(config, options).map(({ field, label }) => options[field].own && `${label} ${options[field].on ? 'on' : 'off'}`),
  ].filter(Boolean);
}
