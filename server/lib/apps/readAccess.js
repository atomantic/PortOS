/**
 * Who may read each field of a managed app through GET /api/apps: everyone, only an operator, or everyone after a projection.
 *
 * The list is an open read, so a device on the network of an install with no password gets it too. The sidebar, the
 * app cards and the app pickers opened there need the name, the state, the ports and the feature switches, but not a
 * host path or command, an account name, the operator's notes or the task settings (#26292). A field with no row here
 * is left out for such a caller, so a new field starts private. GET /api/apps/:id needs an operator.
 */

import { openFields } from '../objects.js';

// Whether the integration is on decides which tabs the app shows. The rest names the user's tracker or monitor.
const onlyEnabled = (config) => (config == null ? config : { enabled: config.enabled });

// Process names and ports are public status metadata; PortOS-local launch overrides (cwd, command, env) stay operator-only.
const openProcesses = (processes) => (Array.isArray(processes)
  ? processes.map((proc) => {
    if (!proc || typeof proc !== 'object') return proc;
    const { cwd: _cwd, command: _command, env: _env, ...open } = proc;
    return open;
  })
  : processes);

/** `'open'`, `'operator'`, or the function that makes the open projection of the value. */
export const APP_READ_ACCESS = Object.freeze({
  id: 'open',
  name: 'open',
  description: 'open',
  type: 'open',
  icon: 'open',
  archived: 'open',
  createdAt: 'open',
  updatedAt: 'open',

  // Host paths and commands.
  repoPath: 'operator',
  companionRepoPaths: 'operator',
  pm2Home: 'operator',
  appIconPath: 'operator',
  envFile: 'operator',
  buildCommand: 'operator',
  updateCommand: 'operator',
  startCommands: 'operator',
  editorCommand: 'operator',
  lifecycle: 'operator',
  nativeLaunch: 'operator',

  // Ports, processes and their state.
  uiPort: 'open',
  devUiPort: 'open',
  apiPort: 'open',
  tlsPort: 'open',
  uiUrl: 'open',
  privateLaunchEnabled: 'open',
  privateLaunchHost: 'operator',
  privateLaunchPolicy: 'operator',
  processes: openProcesses,
  pm2ProcessNames: 'open',
  pm2Status: 'open',
  overallStatus: 'open',
  degraded: 'open',
  hasDeployScript: 'open',
  xcodeScripts: 'open',

  // Workflow and feature switches.
  featureOverrides: 'open',
  contributionMode: 'open',
  sandbox: 'open',
  useStandardIssueLabels: 'open',
  defaultUseWorktree: 'open',
  defaultOpenPR: 'open',
  defaultPrCompletion: 'open',
  mergeHandoffMinQueuedRuns: 'open',
  useAutoMerge: 'open',
  autoApprovePR: 'open',
  adminMerge: 'open',
  publishQualitySnapshot: 'open',
  workTracker: 'open',
  disabledTaskTypes: 'open',
  jira: onlyEnabled,
  datadog: onlyEnabled,

  // Account names, the operator's notes, task settings and task text.
  forgeAccount: 'operator',
  issueFilingLabels: 'operator',
  prReviewerAuthors: 'operator',
  prReviewerAuthorPolicy: 'operator',
  trustedIssueAuthors: 'operator',
  trustedIssueAuthorPolicy: 'operator',
  deploymentModel: 'operator',
  featurePriorities: 'operator',
  taskTypeOverrides: 'operator',
  referenceRepos: 'operator',
  issueWatcherState: 'operator',
  pendingMergePrs: 'operator',
});

/** The app fields that a caller without host control may read. */
export const openApp = (app) => openFields(app, APP_READ_ACCESS);

/** A scheduled task or workflow node with each app's switch and cadence, but without the app's task settings (`taskTypeOverrides`). */
export const withoutAppTaskMetadata = (task) => (task.appOverrides ? {
  ...task,
  appOverrides: Object.fromEntries(Object.entries(task.appOverrides).map(([appId, { taskMetadata: _taskMetadata, ...override }]) => [appId, override])),
} : task);
