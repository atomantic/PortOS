/**
 * Who may read each top-level settings key through GET /api/settings: everyone, only an operator, or everyone after a projection.
 *
 * The response is an open read, so a device on the network of an install with no password gets it too. The pages opened
 * there need the theme, the timezone, the feature switches and the render defaults, but not the home location, a host
 * path, a host command, an account name or a private id (#23950, #24422, #26129). A key with no row here is left out
 * for such a caller, so a new setting starts private. An operator reads the whole document, always without a saved key.
 */

import { withoutPaths } from '../objects.js';
import { projectVoiceClientConfig } from '../voice/clientConfig.js';

// `hidden` tells the boot smoke which values to look for in the other open reads (scripts/lib/openReadPrivacy.js).
const without = (...paths) => Object.assign((value) => withoutPaths(value, ...paths), { hidden: paths });

/** `'open'`, `'operator'`, or the function that makes the open projection of the value. */
export const SETTINGS_READ_ACCESS = Object.freeze({
  agentContext: 'open',
  apiAccess: 'open',
  autoUpdate: 'open',
  autofixer: without('verifyCommand'),
  backup: without('destPath', 'excludePaths'),
  // Host paths of the Blender executable, also behind the operator part of GET /api/code-animation/execution.
  codeAnimationExecution: 'operator',
  codeAnimationExecutionArmed: 'operator',
  codeReview: 'open',
  creativeDirector: 'open',
  creativeProviders: 'open',
  credentialBootstraps: 'operator',
  decisionClassifiers: 'open',
  defaultModel: 'open',
  dockerContainment: 'open',
  embeddings: 'open',
  featurePriorities: 'open',
  federation: 'open',
  filmLookPresets: 'open',
  harnesses: 'open',
  hideFirstRunCard: 'open',
  imageGen: without('local.pythonPath', 'codex.codexPath', 'grok.grokPath', 'agy.agyPath'),
  imessage: 'open',
  instanceAppIcon: 'open',
  instanceFeatureGroups: 'open',
  instanceFeatures: without('eidoverse.worldsRepoUrl'),
  localLlm: without(...['llama', 'mtplx', 'slotstream']
    .flatMap((runtime) => ['model', 'draftModel', 'projector'].map((key) => `${runtime}.launch.${key}`))),
  location: 'operator',
  memoryClassifier: 'open',
  messages: without('replyTemplate', 'forwardTemplate'),
  mortalloom: without('path'),
  music: 'open',
  // Posting account names and the songwriter's legal name.
  musicVideoPublishing: 'operator',
  navDomains: 'open',
  networkSetupPreference: 'open',
  orchestrationProfiles: 'open',
  pipeline: 'open',
  pipelineEditorialChecks: 'open',
  // Workspace and context ids; GET /api/insights/portos-metrics/stitch needs an operator too.
  portosMetricsStitch: 'operator',
  privacy: 'operator',
  renderDefaults: 'open',
  seriesAutopilot: 'open',
  sharingBio: 'open',
  sharingDisplayName: 'open',
  signal: 'open',
  skills: without('externalDirs'),
  softwareAutoMaintenance: 'open',
  spotify: 'open',
  subscriptionCosts: 'open',
  subscriptionPlanTiers: 'open',
  tasteMemory: 'open',
  telegram: without('chatId'),
  theme: 'open',
  themeEffects: 'open',
  themeMode: 'open',
  timezone: 'open',
  untrustedContent: 'open',
  usageApiBilledInstanceIds: 'open',
  videoAudioTrackLimit: 'open',
  videoGen: without('google.projectId'),
  voice: (value) => (value == null ? value : projectVoiceClientConfig(value)),
  writersRoom: 'open',
  youtube: 'open',
});

/** The settings a caller without host control may read. */
export const openSettings = (settings) => Object.fromEntries(Object.entries(settings).flatMap(([key, value]) => {
  const access = Object.hasOwn(SETTINGS_READ_ACCESS, key) ? SETTINGS_READ_ACCESS[key] : 'operator';
  if (access === 'operator') return [];
  return [[key, access === 'open' ? value : access(value)]];
}));
