// Save payload for the Edit App drawer: send only what the user changed.
// The server merges a PUT over the stored record, so an absent key keeps the
// stored value (and keeps following later changes to an inherited default)
// while a key changed to blank is sent so clearing still works.
import { fromPriorityRows } from './AppAuditPrioritiesEditor';

const parsePort = (value) => (value ? parseInt(value, 10) : null);
const trim = (value) => value.trim();
const splitList = (value, separator) => value.split(separator).map(trim).filter(Boolean);

// Each entry maps one payload key to the form keys that feed it. A payload key
// fed by several form keys (lifecycle, native launch, task defaults, DataDog)
// is sent whole when any member changed. `build` returns `undefined` to omit.
const PAYLOAD_FIELDS = [
  ['name', ['name'], f => f.name],
  ['icon', ['icon'], f => f.icon],
  ['description', ['description'], f => trim(f.description)],
  ['repoPath', ['repoPath'], f => f.repoPath],
  ['uiPort', ['uiPort'], f => parsePort(f.uiPort)],
  ['devUiPort', ['devUiPort'], f => parsePort(f.devUiPort)],
  ['apiPort', ['apiPort'], f => parsePort(f.apiPort)],
  ['tlsPort', ['tlsPort'], f => parsePort(f.tlsPort)],
  ['buildCommand', ['buildCommand'], f => trim(f.buildCommand)],
  ['updateCommand', ['updateCommand'], f => trim(f.updateCommand)],
  ['lifecycle', ['lifecycleEnabled', 'lifecycleStart', 'lifecycleStop', 'lifecycleRestart', 'lifecyclePort', 'lifecycleUrl'], (f, app) => {
    if (!f.lifecycleEnabled) return app.lifecycle ? null : undefined;
    return {
      start: trim(f.lifecycleStart),
      stop: trim(f.lifecycleStop),
      restart: trim(f.lifecycleRestart),
      statusPort: Number(f.lifecyclePort),
      ...(trim(f.lifecycleUrl) ? { launchUrl: trim(f.lifecycleUrl) } : {})
    };
  }],
  ['startCommands', ['startCommands'], f => f.startCommands.split('\n').filter(Boolean)],
  ['pm2ProcessNames', ['pm2ProcessNames'], f => splitList(f.pm2ProcessNames, ',')],
  ['nativeLaunch', ['nativeLaunchEnabled', 'nativeLaunchLabel', 'nativeLaunchCommand', 'nativeLaunchProcessName'], f => (f.nativeLaunchEnabled ? {
    label: trim(f.nativeLaunchLabel),
    command: trim(f.nativeLaunchCommand),
    processName: trim(f.nativeLaunchProcessName)
  } : null)],
  ['editorCommand', ['editorCommand'], f => trim(f.editorCommand)],
  ['workTracker', ['workTracker'], f => f.workTracker || 'auto'],
  ['contributionMode', ['contributionMode'], f => f.contributionMode],
  // Blank goes back to the default, which follows the contribution mode.
  ['sandbox', ['sandbox'], f => f.sandbox || null],
  ['issueFilingLabels', ['issueFilingLabels'], f => splitList(f.issueFilingLabels, ',')],
  ['useStandardIssueLabels', ['useStandardIssueLabels'], f => f.useStandardIssueLabels],
  ['forgeAccount', ['forgeAccount'], f => trim(f.forgeAccount)],
  ['defaultPrCompletion', ['defaultPrCompletion'], f => f.defaultPrCompletion],
  ['useAutoMerge', ['useAutoMerge'], f => f.useAutoMerge],
  ['autoApprovePR', ['autoApprovePR'], f => f.autoApprovePR],
  ['adminMerge', ['adminMerge'], f => f.adminMerge],
  ['prReviewerAuthors', ['prReviewerAuthors'], f => f.prReviewerAuthors.split(/[,\s]+/).filter(Boolean)],
  ['trustedIssueAuthors', ['trustedIssueAuthors'], f => f.trustedIssueAuthors.split(/[,\s]+/).filter(Boolean)],
  ['publishQualitySnapshot', ['publishQualitySnapshot'], f => f.publishQualitySnapshot],
  // Empty string clears it, so audits fall back to the repository's docs.
  ['deploymentModel', ['deploymentModel'], f => trim(f.deploymentModel)],
  ['defaultUseWorktree', ['defaultUseWorktree', 'defaultOpenPR'], f => f.defaultUseWorktree],
  ['defaultOpenPR', ['defaultUseWorktree', 'defaultOpenPR'], f => f.defaultOpenPR],
  // Blank clears the threshold, which turns pending-merge handoff off.
  ['mergeHandoffMinQueuedRuns', ['mergeHandoffMinQueuedRuns'], f => (trim(f.mergeHandoffMinQueuedRuns) ? Number(trim(f.mergeHandoffMinQueuedRuns)) : null)],
  ['featureOverrides', ['featureOverrides'], f => f.featureOverrides],
  ['featurePriorities', ['featurePriorities'], f => fromPriorityRows(f.featurePriorities)],
  // The server replaces the whole object, so the settings are sent while DataDog is off too.
  ['datadog', ['datadogEnabled', 'datadogInstanceId', 'datadogServiceName', 'datadogEnvironment'], f => ({
    enabled: f.datadogEnabled,
    instanceId: f.datadogInstanceId || undefined,
    serviceName: f.datadogServiceName || undefined,
    environment: f.datadogEnvironment || undefined
  })],
];

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Form keys whose value differs from the loaded form. */
export const changedFormKeys = (initialForm, formData) =>
  Object.keys(initialForm).filter(key => !sameValue(formData[key], initialForm[key]));

/** PUT body holding only the payload keys fed by a changed form key. */
export function buildAppSavePayload(initialForm, formData, app) {
  const changed = new Set(changedFormKeys(initialForm, formData));
  const payload = {};
  for (const [key, formKeys, build] of PAYLOAD_FIELDS) {
    if (!formKeys.some(formKey => changed.has(formKey))) continue;
    const value = build(formData, app);
    if (value !== undefined) payload[key] = value;
  }
  return payload;
}
