import { ServerError } from '../lib/errorHandler.js';
import { isAppSandboxed } from '../lib/apps/sandboxRules.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { parseGitHubUrl } from '../lib/repoUrl.js';
import {
  INSTANCE_FEATURES,
  INSTANCE_FEATURE_IDS,
  INSTANCE_FEATURE_GROUPS,
  NAV_DOMAINS,
  resolveInstanceFeature,
  resolveInstanceFeatureGroups,
  resolveInstanceFeatures as resolveRegistryInstanceFeatures,
  resolveNavDomains,
  storedInstanceFeatureGroupEnabled,
  storedInstanceFeatureOverride,
} from '../lib/instanceFeatureRegistry.js';
import { isPlainObject } from '../lib/objects.js';
import { DEFAULT_EIDOVERSE_WORLDS_REPO, normalizeEidoverseWorldsRepo } from '../lib/eidoverse/eidoverseWorldsRepo.js';
import { loadLateBoundService } from '../lib/lateBoundServices.js';
import { getSettingsWithStatus, updateSettingsWith } from './settings.js';
import { recordUserAction } from './userActions.js';
import { logEidoverseStartupDeferred } from '../lib/eidoverse/eidoverseStartupLog.js';

// Runtime resolution for the feature registry in
// server/lib/instanceFeatureRegistry.js. Instance features are local to one
// PortOS install. They are deliberately separate from per-feature configuration
// so a feature can remain available when opened directly while its passive
// metrics, reminders, proactive prompts, and NAVIGATION ENTRIES stay quiet on
// installs that do not use it.
//
// A feature gates navigation by tagging nav-manifest entries with its id
// (`feature: 'jira'` in server/lib/navManifest.js) and the matching sidebar rows
// in client/src/components/Layout.jsx. Adding a page to a gated section — or to
// a section listed in navManifest's SECTION_FEATURE map — inherits the gate with
// no edit here. navManifest.test.js fails when a nav entry names a feature id
// the registry does not declare.
//
// A DETECTOR is the fresh-install default: a feature the user has never toggled
// shows up only when the integration it fronts is actually configured. It
// returns `null` when detection itself fails, which falls back to
// `defaultEnabled` rather than silently hiding a working integration.
const DETECTORS = {
  datadog: async () => {
    const { hasConfiguredInstances } = await import('./datadog.js');
    return hasConfiguredInstances();
  },
  jira: async () => {
    const { hasConfiguredInstances } = await import('./jira.js');
    return hasConfiguredInstances();
  },
  // The rigging runtime is a machine-local install, not a config file — so "configured"
  // here means the Blender module actually imports. The probe memoizes its answer, so
  // this does not spawn an interpreter on every page load's feature read.
  rigging: async () => {
    const { getRiggingReadiness } = await import('./rigging/readiness.js');
    // FAIL CLOSED, unlike the config-file detectors above. Those fail open because an
    // unreadable config file still means the integration is probably set up; here a
    // probe that could not answer means the runtime may simply not exist, and
    // advertising rigging on such a host trades a named blocker for a spawn error.
    const readiness = await getRiggingReadiness().catch((error) => {
      console.error(`❌ Rigging readiness detection failed: ${error.message}`);
      return null;
    });
    return readiness?.ready === true;
  },
  facetime: async () => {
    if (process.platform !== 'darwin') return false;
    const { checkLocalSetup } = await import('./voice/facetimeBridge.js');
    const report = await checkLocalSetup();
    return report.helper?.ok === 'ok' && report.identity?.ok === 'ok';
  },
  // On while any managed app runs its installs and tests in Docker. Reads the app registry only, never Docker.
  'docker-containment': async () => {
    const { getAllApps } = await import('./apps.js');
    return (await getAllApps({ includeArchived: false })).some(isAppSandboxed);
  },
  // Cheap and fail-closed: platform, app bundle and the EnableAPIServer pref —
  // no AppleScript, no socket connect, never launches iTerm2.
  iterm: async () => {
    if (process.platform !== 'darwin') return false;
    const { detectItermInstall } = await import('./itermAuth.js');
    const install = await detectItermInstall().catch(() => null);
    return install?.state === 'ready';
  },
};

const FEATURE_BY_ID = new Map(INSTANCE_FEATURES.map((feature) => [feature.id, feature]));
const GROUP_BY_ID = new Map(INSTANCE_FEATURE_GROUPS.map((group) => [group.id, group]));
const DOMAIN_BY_ID = new Map(NAV_DOMAINS.map((domain) => [domain.id, domain]));
const DETECTOR_IDS = new Set(Object.keys(DETECTORS));

export { resolveInstanceFeatureGroups, resolveNavDomains };

// One feature's detector: `true`/`false` when it answered, `null` when the
// feature has no detector or the probe threw — so the caller falls back to
// `defaultEnabled` rather than reading a failed probe as "not configured".
const runDetector = async (featureId) => {
  if (typeof DETECTORS[featureId] !== 'function') return null;
  const configured = await DETECTORS[featureId]().catch((error) => {
    console.error(`❌ Instance feature "${featureId}" detection failed: ${error.message}`);
    return null;
  });
  return typeof configured === 'boolean' ? configured : null;
};

export async function detectFeatureConfiguration() {
  return Object.fromEntries(await Promise.all(
    INSTANCE_FEATURE_IDS.map(async (id) => [id, await runDetector(id)]),
  ));
}

export const resolveInstanceFeatures = (settings = {}, { corrupt = false, detected = {} } = {}) => (
  resolveRegistryInstanceFeatures(settings, { corrupt, detected, detectorIds: DETECTOR_IDS })
);

// Late-bound: the many suites that read one feature flag must not depend on the
// Eidoverse install and world runtime graph (#17896).
const eidoverseService = () => loadLateBoundService('eidoverse');

const configuredEidoverseRepo = (settings) => {
  const configured = settings?.instanceFeatures?.eidoverse?.worldsRepoUrl;
  if (typeof configured !== 'string') return DEFAULT_EIDOVERSE_WORLDS_REPO;
  const parsed = parseGitHubUrl(configured);
  return parsed
    ? normalizeEidoverseWorldsRepo(configured)
    : DEFAULT_EIDOVERSE_WORLDS_REPO;
};

export async function assertConfiguredEidoverseInstalled() {
  const [{ settings }, { assertEidoverseInstalled }] = await Promise.all([getSettingsWithStatus(), eidoverseService()]);
  return assertEidoverseInstalled({ worldsRepoUrl: configuredEidoverseRepo(settings) });
}

const attachSetupStatus = async (features, settings) => {
  const [eidoverse, portosOrigin] = await Promise.all([
    eidoverseService().then(({ getEidoverseStatus }) => getEidoverseStatus({ worldsRepoUrl: configuredEidoverseRepo(settings) })),
    getOriginInfo(),
  ]);
  const upstream = 'anima-research';
  const sourceOwners = {
    // A stock clone points at atomantic/PortOS, which identifies the project
    // owner rather than the current user's GitHub account. Only a non-upstream
    // GitHub origin gives us a defensible owner for the "Self" shortcut.
    self: portosOrigin.isGithub && !portosOrigin.isUpstream ? portosOrigin.owner : null,
    upstream,
  };
  return features.map((feature) => (
    feature.id === 'eidoverse' ? { ...feature, setup: { ...eidoverse, worldsBranch: settings?.instanceFeatures?.eidoverse?.worldsBranch ?? (settings?.instanceFeatures?.eidoverse?.worldsRepoUrl || eidoverse.appRegistered ? '' : 'portos'), sourceOwners } } : feature
  ));
};

// `includeSetup: false` skips the Eidoverse host probes and `git remote` read, and
// omits `setup` (repo URL, the operator's GitHub owner) for callers without host control.
export async function getInstanceFeatures({ includeSetup = true } = {}) {
  const [{ corrupt, settings }, detected] = await Promise.all([
    getSettingsWithStatus(),
    detectFeatureConfiguration(),
  ]);
  const resolved = resolveInstanceFeatures(settings, { corrupt, detected });
  const features = includeSetup ? await attachSetupStatus(resolved, settings) : resolved;
  // Corrupt settings already fail every feature closed above; mirror that for
  // groups rather than reading storedGroupEnabled's absent-key default of
  // `true` off of settings we know are untrustworthy.
  const groups = corrupt
    ? INSTANCE_FEATURE_GROUPS.map((group) => ({ ...group, enabled: false }))
    : resolveInstanceFeatureGroups(settings);
  const domains = corrupt
    ? NAV_DOMAINS.map((domain) => ({ ...domain, enabled: false }))
    : resolveNavDomains(settings);
  return { features, groups, domains };
}

export async function updateEidoverseWorldsRepo(worldsRepoUrl, worldsBranch) {
  const normalizedRepoUrl = normalizeEidoverseWorldsRepo(worldsRepoUrl);
  await updateSettingsWith((current) => {
    const instanceFeatures = isPlainObject(current.instanceFeatures) ? current.instanceFeatures : {};
    const eidoverse = isPlainObject(instanceFeatures.eidoverse) ? instanceFeatures.eidoverse : {};
    return {
      ...current,
      instanceFeatures: {
        ...instanceFeatures,
        eidoverse: { ...eidoverse, worldsRepoUrl: normalizedRepoUrl, ...(worldsBranch !== undefined ? { worldsBranch } : {}) },
      },
    };
  });
  return normalizedRepoUrl;
}

export async function updateEidoverseWorldsSource(worldsRepoUrl, worldsBranch) {
  const normalizedRepoUrl = normalizeEidoverseWorldsRepo(worldsRepoUrl);
  const { setEidoverseWorldsOrigin } = await eidoverseService();
  await setEidoverseWorldsOrigin(normalizedRepoUrl, worldsBranch);
  return updateEidoverseWorldsRepo(normalizedRepoUrl, worldsBranch);
}

// The same precedence ladder as `resolveInstanceFeatures`, but probing only this
// feature's detector — the single-feature callers (reminders, metrics, signal
// readers) must not pay for the others' disk reads. Returns `'unavailable'` when
// settings.json is corrupt so telemetry can separate unreadable settings from an
// intentional opt-out.
export async function getInstanceFeatureStatus(featureId) {
  const feature = FEATURE_BY_ID.get(featureId);
  if (!feature) return 'disabled';
  const { corrupt, settings } = await getSettingsWithStatus();
  if (corrupt) return 'unavailable';

  const override = storedInstanceFeatureOverride(feature, settings);
  if (override !== null) return override ? 'enabled' : 'disabled';
  // Same short-circuit as the override check above: a grouped feature whose
  // group is off never needs the detector run either.
  if (feature.group && !storedInstanceFeatureGroupEnabled(feature.group, settings)) return 'disabled';
  const { enabled } = resolveInstanceFeature(featureId, settings, {
    detected: { [featureId]: await runDetector(featureId) },
    hasDetector: DETECTOR_IDS.has(featureId),
  });
  return enabled ? 'enabled' : 'disabled';
}

export async function isInstanceFeatureEnabled(featureId) {
  return (await getInstanceFeatureStatus(featureId)) === 'enabled';
}

async function recordFeatureToggle(id, enabled, { group = false } = {}) {
  const type = group ? 'instance-feature-group.toggle' : 'instance-feature.toggle';
  const happenedAt = new Date().toISOString();
  await recordUserAction({
    type,
    actor: 'user',
    target: id,
    summary: `Toggled instance feature${group ? ' group' : ''} ${id} ${enabled === null ? 'inherit' : enabled ? 'on' : 'off'}`,
    payload: { id, enabled },
    source: { service: 'instanceFeatures', fn: group ? 'updateInstanceFeatureGroup' : 'updateInstanceFeature' },
    happenedAt,
    dedupeKey: `${type}:${id}:${enabled}:${happenedAt}`,
  }).catch((error) => console.error(`❌ Failed to record ${type}: ${error.message}`));
}

export async function updateInstanceFeature(featureId, enabled) {
  if (!FEATURE_BY_ID.has(featureId)) {
    throw new ServerError(`Unknown instance feature: ${featureId}`, { status: 404, code: 'NOT_FOUND' });
  }
  if (featureId === 'eidoverse' && enabled) {
    await assertConfiguredEidoverseInstalled();
  }

  const settings = await updateSettingsWith((current) => {
    const instanceFeatures = isPlainObject(current.instanceFeatures) ? current.instanceFeatures : {};
    const currentFeature = isPlainObject(instanceFeatures[featureId]) ? instanceFeatures[featureId] : {};

    // `enabled === null` is the tri-state override going back to "inherit":
    // drop the stored `enabled` key (keeping any other co-stored key, e.g.
    // eidoverse's worldsRepoUrl) rather than writing a third sentinel value, so
    // storedOverride's existing "key absent" path picks it up unchanged.
    if (enabled === null) {
      const { enabled: _drop, ...rest } = currentFeature;
      const nextInstanceFeatures = { ...instanceFeatures };
      if (Object.keys(rest).length > 0) {
        nextInstanceFeatures[featureId] = rest;
      } else {
        delete nextInstanceFeatures[featureId];
      }
      return { ...current, instanceFeatures: nextInstanceFeatures };
    }

    return {
      ...current,
      instanceFeatures: {
        ...instanceFeatures,
        [featureId]: { ...currentFeature, enabled },
      },
    };
  }, { actor: 'user', skipUserAction: true });

  await recordFeatureToggle(featureId, enabled);

  if (featureId === 'eidoverse') {
    // Use the same admission/readiness path as boot. A saved toggle remains
    // saved even if the external runtime needs repair; never install here.
    const { reconcileEidoverseRuntime } = await loadLateBoundService('eidoverseRuntime');
    await reconcileEidoverseRuntime()
      .catch((error) => logEidoverseStartupDeferred(error));
  }

  const detected = await detectFeatureConfiguration();
  return {
    features: await attachSetupStatus(resolveInstanceFeatures(settings, { detected }), settings),
    groups: resolveInstanceFeatureGroups(settings),
    domains: resolveNavDomains(settings),
  };
}

export async function updateInstanceFeatureGroup(groupId, enabled) {
  if (!GROUP_BY_ID.has(groupId)) {
    throw new ServerError(`Unknown instance feature group: ${groupId}`, { status: 404, code: 'NOT_FOUND' });
  }

  const settings = await updateSettingsWith((current) => {
    const groups = isPlainObject(current.instanceFeatureGroups) ? current.instanceFeatureGroups : {};
    const currentGroup = isPlainObject(groups[groupId]) ? groups[groupId] : {};
    return {
      ...current,
      instanceFeatureGroups: {
        ...groups,
        [groupId]: { ...currentGroup, enabled },
      },
    };
  }, { actor: 'user', skipUserAction: true });
  await recordFeatureToggle(groupId, enabled, { group: true });

  const detected = await detectFeatureConfiguration();
  return {
    features: await attachSetupStatus(resolveInstanceFeatures(settings, { detected }), settings),
    groups: resolveInstanceFeatureGroups(settings),
    domains: resolveNavDomains(settings),
  };
}

// Atomically updates one or more sidebar navigation domain visibility flags
// (and optionally `hideFirstRunCard`) in a single `updateSettingsWith` write.
// Deliberately leaves `settings.instanceFeatures` untouched so choosing a
// mission or hiding a sidebar domain never disables functional features such
// as POST reminders/metrics or Health sync.
export async function updateNavDomains(domainUpdates, { hideFirstRunCard } = {}) {
  const entries = Object.entries(domainUpdates || {}).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    throw new ServerError('At least one navigation domain update is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  for (const [domainId, enabled] of entries) {
    if (!DOMAIN_BY_ID.has(domainId)) {
      throw new ServerError(`Unknown navigation domain: ${domainId}`, { status: 404, code: 'NOT_FOUND' });
    }
    if (typeof enabled !== 'boolean') {
      throw new ServerError(`Navigation domain "${domainId}" enabled value must be a boolean`, { status: 400, code: 'VALIDATION_ERROR' });
    }
  }

  const settings = await updateSettingsWith((current) => {
    const existing = isPlainObject(current.navDomains) ? current.navDomains : {};
    const nextNavDomains = { ...existing };
    for (const [domainId, enabled] of entries) {
      const currentDomain = isPlainObject(existing[domainId]) ? existing[domainId] : {};
      nextNavDomains[domainId] = { ...currentDomain, enabled };
    }
    return {
      ...current,
      navDomains: nextNavDomains,
      ...(typeof hideFirstRunCard === 'boolean' ? { hideFirstRunCard } : {}),
    };
  }, { actor: 'user', skipUserAction: true });

  const happenedAt = new Date().toISOString();
  await recordUserAction({
    type: 'nav-domains.update',
    actor: 'user',
    target: entries.map(([id]) => id).join(','),
    summary: `Updated navigation domain visibility (${entries.length})`,
    payload: { domains: Object.fromEntries(entries), ...(typeof hideFirstRunCard === 'boolean' ? { hideFirstRunCard } : {}) },
    source: { service: 'instanceFeatures', fn: 'updateNavDomains' },
    happenedAt,
    dedupeKey: `nav-domains.update:${entries.map(([id, enabled]) => `${id}=${enabled}`).join(',')}:${happenedAt}`,
  }).catch((error) => console.error(`❌ Failed to record nav-domains.update: ${error.message}`));

  const detected = await detectFeatureConfiguration();
  return {
    features: await attachSetupStatus(resolveInstanceFeatures(settings, { detected }), settings),
    groups: resolveInstanceFeatureGroups(settings),
    domains: resolveNavDomains(settings),
  };
}
