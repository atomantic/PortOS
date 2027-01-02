import { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { formatCount } from '../../lib/formatters';
import {
  DEFAULT_PR_COMPLETION,
  resolveAdminMerge,
  resolveAppPrCompletion,
  resolveAutoApprovePR,
  resolveManualTaskRunShape,
  resolveUseAutoMerge,
} from '../cos/constants';
import { priorityRowsError, toPriorityRows } from './AppAuditPrioritiesEditor';
import { APP_FEATURE_IDS, getAppFeatureOverride } from './constants';
import { changedFormKeys } from './editAppPayload';

export const DEPLOYMENT_MODEL_LIMIT = 2000;
// Mirrors the server bound in server/lib/appValidation.js.
const MERGE_HANDOFF_MIN_QUEUED_RUNS_MAX = 10000;

// Port fields that must be validated on save even when their tab is unmounted.
export const PORT_FIELDS = [
  ['uiPort', 'UI Port'],
  ['devUiPort', 'Dev UI Port'],
  ['apiPort', 'API Port'],
  ['tlsPort', 'TLS Port'],
];

/** Build the initial EditAppDrawer form state from an app record. */
export function buildInitialAppForm(app) {
  const { useWorktree, openPR } = resolveManualTaskRunShape(app);
  return {
    name: app.name,
    icon: app.icon || 'package',
    description: typeof app.description === 'string' ? app.description : '',
    repoPath: app.repoPath,
    uiPort: String(app.uiPort || ''),
    devUiPort: String(app.devUiPort || ''),
    apiPort: String(app.apiPort || ''),
    tlsPort: String(app.tlsPort || ''),
    buildCommand: app.buildCommand || '',
    updateCommand: app.updateCommand || '',
    lifecycleEnabled: Boolean(app.lifecycle),
    lifecycleStart: app.lifecycle?.start ?? '',
    lifecycleStop: app.lifecycle?.stop ?? '',
    lifecycleRestart: app.lifecycle?.restart ?? '',
    lifecyclePort: String(app.lifecycle?.statusPort || app.apiPort || app.uiPort || ''),
    lifecycleUrl: app.lifecycle?.launchUrl || '',
    startCommands: (app.startCommands || []).join('\n'),
    pm2ProcessNames: (app.pm2ProcessNames || []).join(', '),
    nativeLaunchEnabled: !!app.nativeLaunch,
    nativeLaunchLabel: app.nativeLaunch?.label || 'Desktop',
    nativeLaunchCommand: app.nativeLaunch?.command || '',
    nativeLaunchProcessName: app.nativeLaunch?.processName || '',
    editorCommand: app.editorCommand || 'code .',
    workTracker: app.workTracker || 'auto',
    contributionMode: app.contributionMode ?? 'origin',
    sandbox: app.sandbox ?? '',
    issueFilingLabels: Array.isArray(app.issueFilingLabels) ? app.issueFilingLabels.join(', ') : '',
    useStandardIssueLabels: app.useStandardIssueLabels === true,
    // The registry is a hand-editable JSON file, so a non-string here is
    // reachable; `.trim()` on the save path would throw and take the drawer with
    // it. Mirrors the same type guard listForgePinnedApps applies server-side.
    forgeAccount: typeof app.forgeAccount === 'string' ? app.forgeAccount : '',
    defaultOpenPR: openPR,
    defaultPrCompletion: app.defaultPrCompletion || resolveAppPrCompletion(app) || DEFAULT_PR_COMPLETION,
    // Unset means ON for PortOS itself and OFF for every other app.
    useAutoMerge: resolveUseAutoMerge(app),
    // Both default off for every app, PortOS included.
    autoApprovePR: resolveAutoApprovePR(app),
    adminMerge: resolveAdminMerge(app),
    prReviewerAuthors: Array.isArray(app.prReviewerAuthorPolicy?.logins) ? app.prReviewerAuthorPolicy.logins.join(', ') : '',
    trustedIssueAuthors: Array.isArray(app.trustedIssueAuthorPolicy?.logins) ? app.trustedIssueAuthorPolicy.logins.join(', ') : '',
    defaultUseWorktree: useWorktree,
    // Opt-in: publishing writes to the app's own repo, so an app that has never
    // been saved must render unchecked.
    publishQualitySnapshot: app.publishQualitySnapshot === true,
    deploymentModel: typeof app.deploymentModel === 'string' ? app.deploymentModel : '',
    // Blank disables pending-merge CI-backlog handoff (the server's default).
    mergeHandoffMinQueuedRuns: Number.isSafeInteger(app.mergeHandoffMinQueuedRuns) && app.mergeHandoffMinQueuedRuns > 0
      ? String(app.mergeHandoffMinQueuedRuns)
      : '',
    featurePriorities: toPriorityRows(app.featurePriorities),
    featureOverrides: Object.fromEntries(
      APP_FEATURE_IDS.map(featureId => [featureId, getAppFeatureOverride(app, featureId)])
    ),
    datadogEnabled: app.datadog?.enabled || false,
    datadogInstanceId: app.datadog?.instanceId || '',
    datadogServiceName: app.datadog?.serviceName || '',
    datadogEnvironment: app.datadog?.environment || '',
  };
}

/** Validate all EditAppDrawer tabs and return `{ tab, error }` for the first failure, or `null`. */
export function validateEditAppForm({ initialForm, formData, showPorts = true }) {
  // The required Name/Repository Path inputs live on the General tab and are
  // unmounted while any other tab is active, so the browser's `required`
  // constraint validation can't block a Save triggered from another tab.
  if (!formData.name?.trim() || !formData.repoPath?.trim()) {
    return { tab: 'general', error: 'Name and Repository Path are required.' };
  }

  // The port inputs (type="number") live on the Ports & TLS tab and are also
  // unmounted while another tab is active, so a bad value like `1e`/`1.5`
  // would slip past browser validation and get silently truncated by
  // parseInt. Validate each provided port as a whole 1–65535 number.
  for (const [key, label] of showPorts ? PORT_FIELDS : []) {
    const raw = String(formData[key] ?? '').trim();
    if (!raw) continue;
    const port = Number(raw);
    if (!/^\d+$/.test(raw) || port < 1 || port > 65535) {
      return { tab: 'ports', error: `${label} must be a whole number between 1 and 65535.` };
    }
  }

  if (formData.lifecycleEnabled && (
    ![formData.lifecycleStart, formData.lifecycleStop, formData.lifecycleRestart].every(value => value.trim())
    || !/^\d+$/.test(formData.lifecyclePort) || Number(formData.lifecyclePort) < 1 || Number(formData.lifecyclePort) > 65535
  )) {
    return { tab: 'commands', error: 'Set start, stop, and restart commands and a status port from 1 to 65535.' };
  }

  if (!formData.lifecycleEnabled && formData.nativeLaunchEnabled) {
    const nativeFields = [
      ['nativeLaunchLabel', 'Native button label'],
      ['nativeLaunchProcessName', 'Native PM2 process name'],
      ['nativeLaunchCommand', 'Native launch command'],
    ];
    const missing = nativeFields.find(([key]) => !formData[key]?.trim());
    if (missing) {
      return { tab: 'commands', error: `${missing[1]} is required.` };
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(formData.nativeLaunchProcessName.trim())) {
      return { tab: 'commands', error: 'Native PM2 process name may contain only letters, numbers, dots, underscores, and hyphens.' };
    }
  }

  const mergeHandoff = String(formData.mergeHandoffMinQueuedRuns ?? '').trim();
  if (mergeHandoff && (!/^\d+$/.test(mergeHandoff) || Number(mergeHandoff) < 1 || Number(mergeHandoff) > MERGE_HANDOFF_MIN_QUEUED_RUNS_MAX)) {
    return { tab: 'workflow', error: 'Pending-merge CI backlog threshold must be a whole number between 1 and 10,000, or blank to disable.' };
  }

  if (changedFormKeys(initialForm, formData).includes('featurePriorities')) {
    const prioritiesError = priorityRowsError(formData.featurePriorities);
    if (prioritiesError) {
      return { tab: 'workflow', error: prioritiesError };
    }
  }

  if (isTextOverLimit(formData.deploymentModel, DEPLOYMENT_MODEL_LIMIT)) {
    return { tab: 'workflow', error: `Deployment model for quality audits must be ${formatCount(DEPLOYMENT_MODEL_LIMIT)} characters or fewer.` };
  }

  const filingLabels = String(formData.issueFilingLabels ?? '')
    .split(',')
    .map(label => label.trim())
    .filter(Boolean);
  if (filingLabels.length > 10) {
    return { tab: 'workflow', error: 'Extra labels on filed issues can list at most 10 labels.' };
  }
  if (filingLabels.some(label => label.length > 100 || /[\r\n\t"'`$\\]/.test(label))) {
    return { tab: 'workflow', error: 'Each extra filing label must be 100 characters or fewer without quotes, backticks, variables, backslashes, or control characters.' };
  }

  return null;
}
