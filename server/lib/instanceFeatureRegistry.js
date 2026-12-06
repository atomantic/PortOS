// The registry of optional per-install features — the single list that Settings
// > Features renders, `instanceSettingsValidation.js` validates against, and
// `navManifest.js` gates navigation on.
//
// It lives in lib/ (pure data, no I/O) so both a lib and a service can read it
// without a service→lib inversion. Runtime resolution — stored overrides,
// auto-detection, the enabled/disabled answer — is
// `server/services/instanceFeatures.js`.
//
// Adding a feature:
//   1. add a descriptor here;
//   2. tag its pages in navManifest.js (`feature: '<id>'`, or a SECTION_FEATURE
//      entry when a whole sidebar section belongs to it). Destination icons
//      live in NAV_PRESENTATION in client/src/lib/navPresentation.js.
//      Layout inherits the feature, section, and label from NAV_COMMANDS;
//   3. add a `detect` hook in services/instanceFeatures.js when a fresh install
//      should infer the default from whether the integration is configured.
// The validation schemas and the install-wide Features tab pick it up with no
// further edit; managed-app tabs opt into the separate APP_FEATURE_IDS list
// below when they need an app-level inherit/override control.
//
// A feature may carry `group: '<groupId>'` to bucket it under one of
// INSTANCE_FEATURE_GROUPS below. A grouped feature keeps its own tri-state
// override (inherit/on/off, same stored-`enabled` shape every feature already
// uses) but ALSO inherits its group's `enabled` flag when its own override is
// untouched: group off hides every member that has not overridden on, group on
// hands each member back to its own normal resolution (detector, then
// `defaultEnabled`). See resolveOne in services/instanceFeatures.js. An
// ungrouped feature is completely unaffected — this is additive.
import { DECISION_CLASSIFIERS_PAGE_BREADCRUMB } from './navManifest.js';
import { isPlainObject } from './objects.js';

export const INSTANCE_FEATURES = Object.freeze([
  Object.freeze({
    id: 'post',
    label: 'POST',
    description: 'Daily cognitive practice, progress metrics, and reminder prompts.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'autobiography',
    label: 'Autobiography',
    description: 'A daily prompt to write one short life story, with suggested questions and storytelling-craft feedback.',
    // Default ON, like POST: turning the FEATURE off hides the tab and silences
    // the scheduler entirely, while the daily prompt itself stays separately
    // opt-in (config.reminder) so an enabled feature never nudges uninvited.
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'datadog',
    label: 'DataDog',
    description: 'Error monitoring dashboards for apps wired to a DataDog instance.',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'jira',
    label: 'JIRA',
    description: 'Sprint boards, ticket triage, and JIRA reports for apps wired to a JIRA instance.',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'eidoverse',
    label: 'Eidoverse Worlds',
    description: 'An optional shared 3D world for you and your agents, installed as a separately managed app.',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'decision-classifiers',
    label: 'Decision classifiers',
    description: `Local models that answer closed-set questions (reply or not, which bucket, how urgent) in place of a chat call, and abstain when they cannot separate the options. On by default, and does nothing until an engine is installed and ready: install one under ${DECISION_CLASSIFIERS_PAGE_BREADCRUMB}.`,
    // Gates automated integrations only: installing an engine, scoring by hand and
    // training stay explicit actions, and the management page stays visible.
    // On by default because the toggle is one of three conditions, never readiness:
    // a classifier answers only when this is on AND an engine is installed AND that
    // engine is ready (`getDecisionClassifierAvailability`), and every source starts
    // in shadow, where the chat model still gives every answer.
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'gsd',
    label: 'GSD',
    description: 'Get Stuff Done project planning and progress tracking for managed apps.',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'cos-task-templates',
    label: 'CoS task templates',
    description: 'Quick reusable task templates in the Chief of Staff task form.',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'openclaw',
    label: 'OpenClaw',
    description: 'Operator chat with a configured OpenClaw runtime.',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'health',
    label: 'Health tracking',
    description: 'Personal health tracking, MeatSpace records, and MortalLoom iCloud sync.',
    // Health and MortalLoom were previously always visible. Keep existing
    // installs on that behavior until the user explicitly changes the flag.
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'iterm',
    label: 'iTerm2 sessions',
    description: 'Show and type into this Mac\'s live iTerm2 sessions from the Shell page. Needs iTerm2 with Settings → General → Magic → Enable Python API.',
    // The detector in services/instanceFeatures.js turns it on only on a Mac
    // with iTerm2 installed and its Python API enabled; no host is ever probed
    // beyond an app-bundle check and one `defaults read` (docs/ITERM.md).
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'rigging',
    label: 'Character rigging',
    description: 'Blender-backed rigging for generated 3D characters. Needs a provisioned Blender Python runtime on this machine.',
    // Off until a runtime is actually present: the detector in
    // services/instanceFeatures.js turns it on only when the probe says the Blender
    // module imports, so a fresh install never advertises a capability it cannot run.
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'docker-containment',
    label: 'Docker containment',
    description: 'Run untrusted dependency installs, tests and autofix verification in a throwaway Linux container with no credentials and registry-only network. Needs Docker Desktop or Docker Engine on this machine.',
    // No detector: a fresh install makes no Docker call until the user turns it on.
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'facetime',
    label: 'FaceTime Audio',
    description: 'Machine-local FaceTime Audio call controls and setup checks.',
    defaultEnabled: false,
    group: 'comms',
  }),
  Object.freeze({
    id: 'imessage',
    label: 'iMessage',
    description: 'Machine-local iMessage and SMS reading, spam blocklist, and Tribe sync.',
    defaultEnabled: true,
    group: 'comms',
  }),
  Object.freeze({
    id: 'signal',
    label: 'Signal',
    description: 'Machine-local Signal Desktop message reading and Tribe sync.',
    defaultEnabled: true,
    group: 'comms',
  }),
  Object.freeze({
    id: 'x',
    label: 'X',
    description: 'X (Twitter) reach and health tracking, draft posts, and account safety controls.',
    defaultEnabled: true,
    group: 'comms',
  }),
  Object.freeze({
    id: 'stacker-news',
    label: 'Stacker News',
    description: 'Stacker News community monitoring, triage queue, and draft composition.',
    defaultEnabled: true,
    group: 'comms',
  }),
  Object.freeze({
    id: 'beeper',
    label: 'Beeper',
    description: 'Local Beeper Desktop bridge — WhatsApp, Discord, Telegram, and other bridged networks, mirrored machine-local.',
    // No detector, by design (fork issue #11 decision): a token-presence gate
    // can't bootstrap the very screen that sets the token. A plain manual
    // toggle, off by default, like every other feature with no detector.
    defaultEnabled: false,
    group: 'comms',
  }),
]);

export const INSTANCE_FEATURE_IDS = Object.freeze(INSTANCE_FEATURES.map((feature) => feature.id));

// Buckets features under one group toggle with per-feature overrides (#40).
// Membership: comms (FaceTime Audio, iMessage, Signal, X, Stacker News, Beeper
// — #30 joined Beeper to the group #40 stood up, and X/Stacker News joined
// after). Widening membership is a one-line change to a feature's `group`
// above; adding a new group is a one-line addition here. A group's own
// `enabled` flag defaults to true (see storedGroupEnabled in
// services/instanceFeatures.js) so registering this never hides a feature an
// existing install already saw with no settings write required.
export const INSTANCE_FEATURE_GROUPS = Object.freeze([
  Object.freeze({
    id: 'comms',
    label: 'Comms',
    description: 'Chat and calling integrations, bucketed under one group toggle.',
  }),
]);

export const INSTANCE_FEATURE_GROUP_IDS = Object.freeze(INSTANCE_FEATURE_GROUPS.map((group) => group.id));

// These are the feature tabs shown on a managed app. POST is install-wide only;
// it has no app-level tab or override. Keep this list next to the registry so
// the app schema and client resolver cannot drift from the feature catalog.
export const APP_FEATURE_IDS = Object.freeze(['datadog', 'jira', 'gsd']);

// Features whose runtime state can auto-enable via a detector in
// `server/services/instanceFeatures.js`. Kept in this pure leaf so post-listen
// warmup can fail open for untouched detector-backed features without importing
// `instanceFeatures.js` or spawning probes (such as rigging's Blender import).
export const DETECTOR_FEATURE_IDS = Object.freeze(['datadog', 'jira', 'rigging', 'facetime', 'iterm']);

const DETECTOR_FEATURE_ID_SET = new Set(DETECTOR_FEATURE_IDS);
const FEATURE_BY_ID = new Map(INSTANCE_FEATURES.map((feature) => [feature.id, feature]));

// The stored override for one feature: `true`/`false` when the user has toggled
// it, `null` when they never have. `null` is the signal that detection (and then
// `defaultEnabled`) decides — distinct from a stored `false`, which must keep
// the feature off even once the integration is configured. Setting a grouped
// feature's override back to "inherit" (updateInstanceFeature(id, null)) drops
// the stored key entirely, so it reads `null` here exactly like a feature that
// was never touched — no third sentinel value for this function to learn.
export const storedInstanceFeatureOverride = (feature, settings) => {
  const instanceFeatures = settings?.instanceFeatures;
  if (instanceFeatures === undefined) return null;
  if (!isPlainObject(instanceFeatures)) return false;
  if (!Object.hasOwn(instanceFeatures, feature.id)) return null;

  const featureSettings = instanceFeatures[feature.id];
  if (!isPlainObject(featureSettings)) return false;
  const stored = featureSettings.enabled;
  if (stored === undefined) return null;
  return typeof stored === 'boolean' ? stored : false;
};

// A feature group's own on/off flag (#40), default `true` — opt-out, not
// opt-in — so registering a group never hides a feature an existing install
// already saw with no settings write required. Malformed shapes fail toward
// `false`, the same posture as storedInstanceFeatureOverride above: untrustworthy
// settings must not be read as a confident "on".
export const storedInstanceFeatureGroupEnabled = (groupId, settings) => {
  const groups = settings?.instanceFeatureGroups;
  if (groups === undefined) return true;
  if (!isPlainObject(groups)) return false;
  if (!Object.hasOwn(groups, groupId)) return true;

  const groupSettings = groups[groupId];
  if (!isPlainObject(groupSettings)) return false;
  const stored = groupSettings.enabled;
  if (stored === undefined) return true;
  return typeof stored === 'boolean' ? stored : false;
};

const resolveFeatureState = (feature, settings, { corrupt = false, detected = {}, hasDetector = false } = {}) => {
  if (corrupt) return { enabled: false, source: 'default' };

  const override = storedInstanceFeatureOverride(feature, settings);
  if (override !== null) return { enabled: override, source: 'explicit' };

  // No override: a grouped feature still answers to its group. Group OFF hides
  // every member that hasn't overridden on (handled above); group ON — the
  // default — hands the feature back to its own normal resolution below.
  if (feature.group && !storedInstanceFeatureGroupEnabled(feature.group, settings)) {
    return { enabled: false, source: 'group-off' };
  }

  const configured = detected?.[feature.id];
  if (typeof configured === 'boolean') return { enabled: configured, source: 'auto' };

  // Detection was supposed to answer and couldn't (unreadable or malformed
  // config). FAIL OPEN — show the feature — rather than falling through to
  // `defaultEnabled`, which is `false` for both integrations and would hide the
  // page on exactly the install that needs it: the config file EXISTS, so the
  // integration is probably set up, and /devtools/jira is itself where the user
  // goes to fix it. Hiding it there strands them. Mirrors the client hook, which
  // also fails open when it cannot read the feature list.
  if (hasDetector) {
    return { enabled: true, source: 'detect-failed' };
  }
  return { enabled: feature.defaultEnabled, source: 'default' };
};

export const resolveInstanceFeature = (featureId, settings = {}, options = {}) => {
  const feature = FEATURE_BY_ID.get(featureId);
  if (!feature) return { id: featureId, enabled: false, source: 'default' };
  const { enabled, source } = resolveFeatureState(feature, settings, options);
  return { ...feature, enabled, source };
};

// Warmup-only feature gate: respects explicit overrides, group toggles, and
// registry defaults without running detectors. Untouched detector-backed
// features and corrupt settings fail open so revision-mixing warmup never
// leaves auto-enabled features cold for the lifetime of the process.
export const shouldWarmInstanceFeature = (featureId, settings = {}, { corrupt = false } = {}) => {
  if (corrupt) return true;
  return resolveInstanceFeature(featureId, settings, {
    hasDetector: DETECTOR_FEATURE_ID_SET.has(featureId),
  }).enabled;
};

// The resolved list Settings > Features renders for the group toggles
// themselves — parallel to resolveInstanceFeatures below, but there is no
// detection or `corrupt`-settings special case beyond storedGroupEnabled's own
// fail-closed-on-malformed-shape handling.
export const resolveInstanceFeatureGroups = (settings = {}) => (
  INSTANCE_FEATURE_GROUPS.map((group) => ({
    ...group,
    enabled: storedInstanceFeatureGroupEnabled(group.id, settings),
  }))
);

export const resolveInstanceFeatures = (settings = {}, { corrupt = false, detected = {}, detectorIds } = {}) => (
  INSTANCE_FEATURES.map((feature) => {
    const { enabled, source } = resolveFeatureState(feature, settings, {
      corrupt,
      detected,
      hasDetector: Boolean(detectorIds?.has(feature.id)),
    });
    return {
      ...feature,
      enabled,
      // How `enabled` was decided, so the Features tab can say whether the user
      // set it or the install auto-detected the integration.
      source,
    };
  })
);

/**
 * How many instances an integration's config file declares — the signal every
 * `detect` hook is built on.
 *
 * THROWS on a malformed shape rather than counting it, because every wrong
 * answer here is silently wrong: `{"instances": "bad"}` would count its three
 * CHARACTER keys as three configured instances, and `{"instances": []}` (or
 * `null`) would report a confident zero. Both are "the file is not what we
 * think", which the caller must treat as detection failure — not as a
 * trustworthy count. An absent file never reaches here; it resolves to the
 * empty default upstream, which is a trustworthy zero.
 */
export const countConfiguredInstances = (config, label = 'instance config') => {
  const instances = config?.instances;
  if (!isPlainObject(instances)) {
    throw new Error(`Malformed ${label}: "instances" must be an object`);
  }
  return Object.keys(instances).length;
};
