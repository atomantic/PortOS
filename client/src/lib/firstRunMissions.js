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

// Optional top-level sidebar domains that a first-run mission scopes.
// Core navigation (Dashboard, Review Hub, Apps, Goals, Settings) stays ungated.
// These IDs map to `settings.navDomains` — kept separate from functional
// `settings.instanceFeatures` (`post`, `health`, `gsd`, etc.) so choosing a
// mission only tailors navigation visibility and never turns off reminders,
// metrics, or background sync.
export const OPTIONAL_NAV_DOMAIN_IDS = Object.freeze([
  'brain',
  'calendar',
  'cos',
  'comms',
  'create',
  'devtools',
  'health',
  'models',
  'identity',
  'brain-training',
]);

const hiddenDomainsFor = (visible) => Object.freeze(
  OPTIONAL_NAV_DOMAIN_IDS.filter((id) => !visible.includes(id)),
);

export const FIRST_RUN_MISSIONS = Object.freeze([
  Object.freeze({
    id: 'creative-studio',
    label: 'Creative studio',
    description: 'Start a story, universe, or production pipeline.',
    to: '/start-story',
    layoutId: 'studio',
    icon: 'Clapperboard',
    domains: Object.freeze(['create', 'models']),
    hiddenDomains: hiddenDomainsFor(['create', 'models']),
  }),
  Object.freeze({
    id: 'personal-knowledge',
    label: 'Personal knowledge',
    description: 'Capture thoughts into your inbox and notes.',
    to: '/brain/inbox',
    layoutId: 'daily-focus',
    icon: 'Brain',
    domains: Object.freeze(['brain', 'calendar', 'health', 'identity']),
    hiddenDomains: hiddenDomainsFor(['brain', 'calendar', 'health', 'identity']),
  }),
  Object.freeze({
    id: 'run-my-machines',
    label: 'Run my machines',
    description: 'Launch and manage the apps on this install.',
    to: '/apps',
    layoutId: 'ops',
    icon: 'Monitor',
    domains: Object.freeze(['devtools', 'models']),
    hiddenDomains: hiddenDomainsFor(['devtools', 'models']),
  }),
  Object.freeze({
    id: 'delegate-work',
    label: 'Delegate work',
    description: 'Hand a task to the Chief of Staff agent queue.',
    to: '/cos/tasks',
    layoutId: 'agent-watch',
    icon: 'ListChecks',
    domains: Object.freeze(['cos', 'comms', 'models']),
    hiddenDomains: hiddenDomainsFor(['cos', 'comms', 'models']),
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

// Build the full domain visibility map `{ [domainId]: boolean }` for one atomic
// `PUT /api/settings/features/domains` write.
export function missionDomainMap(mission) {
  const visible = new Set(mission?.domains || []);
  return Object.fromEntries(OPTIONAL_NAV_DOMAIN_IDS.map((id) => [id, visible.has(id)]));
}

// Re-enable every optional sidebar domain in one atomic write.
export function allNavDomainsEnabledMap() {
  return Object.fromEntries(OPTIONAL_NAV_DOMAIN_IDS.map((id) => [id, true]));
}

export function getActiveMissionId(navDomains) {
  if (!Array.isArray(navDomains) || navDomains.length === 0) return null;
  const byId = new Map(navDomains.map((item) => [item?.id, item?.enabled]));
  const match = FIRST_RUN_MISSIONS.find((mission) => (
    mission.domains.every((id) => byId.get(id) === true)
    && mission.hiddenDomains.every((id) => byId.get(id) === false)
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
