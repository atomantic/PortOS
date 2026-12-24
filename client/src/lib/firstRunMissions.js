// First-run missions (issue #5640).
//
// Dashboard first-run missions (#5640). `FIRST_RUN_MISSIONS` is the four-slice catalog (Creative
// studio → `/start-story`, Personal knowledge → `/brain/inbox`, Run my machines → `/apps`, Delegate
// work → `/cos/tasks`) plus the matching Settings → Features ids each mission writes.
// `shouldShowFirstRunCard` / `parseFirstRunQueryParam` / `featuresToEnable` are the show/hide and
// write-set helpers — `/` only, session dismiss vs durable `hideFirstRunCard`, `?firstRun=` force
// on/off. Pure / React-free; the card lives in `components/onboarding/`.
//
// Pure data + visibility helpers for the dashboard first-run card. One mission
// per top-level PortOS slice that has a natural entry point. A mission writes
// ONLY the matching Settings → Features toggles (via the existing features
// PUT) and nothing else — no AI provider, no credential, no LLM call.
//
// Auto-detected integrations (datadog, jira, eidoverse, facetime) are omitted
// on purpose: enabling them without the integration they front is noise, and
// eidoverse's PUT 409s until Worlds is installed. POST is its own section.

export const FIRST_RUN_QUERY_PARAM = 'firstRun';
export const FIRST_RUN_HIDE_SETTING = 'hideFirstRunCard';
export const FIRST_RUN_SESSION_KEY = 'portos-first-run-dismissed';
export const FIRST_RUN_PATH = '/';

// Optional top-level sidebar domains that a first-run mission can scope.
// Core navigation (Dashboard, Review Hub, Apps, Goals, Settings) stays ungated.
export const OPTIONAL_DOMAIN_FEATURE_IDS = Object.freeze([
  'brain',
  'calendar',
  'cos',
  'comms',
  'create',
  'devtools',
  'health',
  'models',
  'identity',
  'post',
]);

const disabledDomainsFor = (enabled) => Object.freeze(
  OPTIONAL_DOMAIN_FEATURE_IDS.filter((id) => !enabled.includes(id)),
);

export const FIRST_RUN_MISSIONS = Object.freeze([
  Object.freeze({
    id: 'creative-studio',
    label: 'Creative studio',
    description: 'Start a story, universe, or production pipeline.',
    to: '/start-story',
    icon: 'Clapperboard',
    features: Object.freeze(['create', 'models']),
    disabledFeatures: disabledDomainsFor(['create', 'models']),
  }),
  Object.freeze({
    id: 'personal-knowledge',
    label: 'Personal knowledge',
    description: 'Capture thoughts into your inbox and notes.',
    to: '/brain/inbox',
    icon: 'Brain',
    features: Object.freeze(['brain', 'calendar', 'health', 'identity']),
    disabledFeatures: disabledDomainsFor(['brain', 'calendar', 'health', 'identity']),
  }),
  Object.freeze({
    id: 'run-my-machines',
    label: 'Run my machines',
    description: 'Launch and manage the apps on this install.',
    to: '/apps',
    icon: 'Monitor',
    features: Object.freeze(['devtools', 'models', 'gsd']),
    disabledFeatures: disabledDomainsFor(['devtools', 'models', 'gsd']),
  }),
  Object.freeze({
    id: 'delegate-work',
    label: 'Delegate work',
    description: 'Hand a task to the Chief of Staff agent queue.',
    to: '/cos/tasks',
    icon: 'ListChecks',
    features: Object.freeze(['cos', 'comms', 'models']),
    disabledFeatures: disabledDomainsFor(['cos', 'comms', 'models']),
  }),
]);

const QUERY_ON = new Set(['1', 'true', 'on', 'yes']);
const QUERY_OFF = new Set(['0', 'false', 'off', 'no']);

// `?firstRun=1` / `on` / `true` forces the card on; `0` / `off` / `false`
// forces it off. Anything else (including a missing param) is no override —
// the URL is demonstration-only and is never persisted.
export function parseFirstRunQueryParam(raw) {
  if (raw == null || raw === '') return null;
  const value = String(raw).trim().toLowerCase();
  if (QUERY_ON.has(value)) return true;
  if (QUERY_OFF.has(value)) return false;
  return null;
}

export function featuresToEnable(mission, instanceFeatures) {
  const list = Array.isArray(instanceFeatures) ? instanceFeatures : [];
  return (mission?.features || []).filter((id) => {
    const feature = list.find((item) => item?.id === id);
    return !feature || feature.enabled !== true;
  });
}

export function featuresToDisable(mission, instanceFeatures) {
  const list = Array.isArray(instanceFeatures) ? instanceFeatures : [];
  return (mission?.disabledFeatures || []).filter((id) => {
    const feature = list.find((item) => item?.id === id);
    return !feature || feature.enabled !== false;
  });
}

export function missionFeatureUpdates(mission, instanceFeatures) {
  return [
    ...featuresToEnable(mission, instanceFeatures).map((id) => ({ id, enabled: true })),
    ...featuresToDisable(mission, instanceFeatures).map((id) => ({ id, enabled: false })),
  ];
}

export function getActiveMissionId(instanceFeatures) {
  if (!Array.isArray(instanceFeatures) || instanceFeatures.length === 0) return null;
  const byId = new Map(instanceFeatures.map((item) => [item?.id, item?.enabled]));
  const match = FIRST_RUN_MISSIONS.find((mission) => (
    mission.features
      .filter((id) => OPTIONAL_DOMAIN_FEATURE_IDS.includes(id))
      .every((id) => byId.get(id) === true)
    && mission.disabledFeatures.every((id) => byId.get(id) === false)
  ));
  return match?.id ?? null;
}

export function shouldShowFirstRunCard({
  pathname,
  queryForce = null,
  settingsLoaded = false,
  hideSetting = false,
  sessionDismissed = false,
} = {}) {
  if (pathname !== FIRST_RUN_PATH) return false;
  if (queryForce === true) return true;
  if (queryForce === false) return false;
  if (!settingsLoaded) return false;
  if (hideSetting) return false;
  if (sessionDismissed) return false;
  return true;
}

let firstRunCardVisible = false;
const visibilityListeners = new Set();

export function isFirstRunCardVisible() {
  return firstRunCardVisible;
}

export function setFirstRunCardVisible(visible) {
  const next = Boolean(visible);
  if (next === firstRunCardVisible) return;
  firstRunCardVisible = next;
  for (const listener of visibilityListeners) listener(next);
}

export function subscribeFirstRunCardVisible(listener) {
  visibilityListeners.add(listener);
  return () => { visibilityListeners.delete(listener); };
}
