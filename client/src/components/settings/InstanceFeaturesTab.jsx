import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import toast from '../ui/Toast';
import PageSkeleton from '../ui/PageSkeleton';
import ToggleSwitch from '../ToggleSwitch';
import RiggingRuntimeCard from './RiggingRuntimeCard';
import DockerContainmentCard from './DockerContainmentCard';
import StitchReportingCard from '../insights/StitchReportingCard';
import EidoverseSetupDrawer from './EidoverseSetupDrawer';
import { useInstanceFeatures, publishInstanceFeatures } from '../../hooks/useInstanceFeatures.js';
import { isGitHubRepoUrl, parseGitHubUrl } from '../../lib/repoUrl.js';
import { EIDOVERSE_SOLO_PATH } from '../../services/appUrls.js';
import {
  installEidoverseFeature,
  updateEidoverseWorldsSource,
  updateInstanceFeature,
  updateInstanceFeatureGroup,
  updateNavDomains,
} from '../../services/apiSystem.js';

// How the current value was decided, so a user who never touched the toggle can
// see that the install picked it up from a configured integration rather than
// guessing why a section is missing from the sidebar.
const sourceHint = (feature) => {
  if (feature.source !== 'auto') return null;
  return feature.enabled
    ? `Detected automatically — this install has ${feature.label} configured.`
    : `Detected automatically — no ${feature.label} instance is configured yet.`;
};

// A grouped feature's own tri-state override, inferred from the resolved
// `source`/`enabled` the server already sends — no separate field needed.
// `source === 'explicit'` is the only way an override is stored (see
// resolveOne in server/services/instanceFeatures.js); anything else (`auto`,
// `default`, `detect-failed`, `group-off`) means the feature is inheriting.
const overrideOf = (feature) => (feature.source === 'explicit' ? (feature.enabled ? 'on' : 'off') : 'inherit');

const githubBrowseUrl = (url) => {
  const parsed = parseGitHubUrl(url);
  return parsed ? `https://github.com/${parsed.owner}/${parsed.repo}` : null;
};

const SourceChoiceButton = ({ active, ariaLabel, children, disabled = false, onClick }) => (
  <button
    type="button"
    aria-pressed={active}
    aria-label={ariaLabel}
    disabled={disabled}
    onClick={onClick}
    className={`min-h-[36px] px-3 py-1.5 text-xs rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${active
      ? 'bg-port-accent text-port-on-accent'
      : 'text-port-text-muted hover:text-port-text hover:bg-port-border/70'}`}
  >
    {children}
  </button>
);

export function InstanceFeaturesTab() {
  const { features, groups, domains, error, reload } = useInstanceFeatures();
  const [savingId, setSavingId] = useState(null);
  const [eidoverseDrawerOpen, setEidoverseDrawerOpen] = useState(false);
  const [updatingEidoverseSource, setUpdatingEidoverseSource] = useState(false);
  const [recheckingEidoverse, setRecheckingEidoverse] = useState(false);

  // The toggle is announced on the shared INSTANCE_FEATURES_CHANGED channel, so
  // the sidebar, the ⌘K palette, and the dashboard widgets that already listen
  // all follow it — no reload, and no second broadcast path to keep in step.
  const handleToggle = async (feature) => {
    if (!feature?.id || savingId) return;
    const enabled = !feature.enabled;
    setSavingId(feature.id);

    const result = await updateInstanceFeature(feature.id, enabled, { silent: true }).catch((err) => {
      toast.error(err.message || `Could not update ${feature.label}`);
      return null;
    });

    if (result) publishInstanceFeatures(result.features, { featureId: feature.id, enabled, groups: result.groups, domains: result.domains });
    setSavingId(null);
  };

  const handleDomainToggle = async (domain) => {
    if (!domain?.id || savingId) return;
    const enabled = !domain.enabled;
    setSavingId(`domain:${domain.id}`);

    const result = await updateNavDomains({ [domain.id]: enabled }, { silent: true }).catch((err) => {
      toast.error(err.message || `Could not update ${domain.label}`);
      return null;
    });

    if (result) publishInstanceFeatures(result.features, { groups: result.groups, domains: result.domains });
    setSavingId(null);
  };

  // A grouped feature's three-way control (#40): 'inherit' clears the stored
  // override (enabled: null) rather than writing a boolean, so the feature goes
  // back to answering its group/detector/default exactly as if never touched.
  const handleOverrideChange = async (feature, nextOverride) => {
    if (!feature?.id || savingId || overrideOf(feature) === nextOverride) return;
    const enabled = nextOverride === 'inherit' ? null : nextOverride === 'on';
    setSavingId(feature.id);

    const result = await updateInstanceFeature(feature.id, enabled, { silent: true }).catch((err) => {
      toast.error(err.message || `Could not update ${feature.label}`);
      return null;
    });

    if (result) publishInstanceFeatures(result.features, { featureId: feature.id, enabled, groups: result.groups, domains: result.domains });
    setSavingId(null);
  };

  // The group's own toggle (#40). Namespaced with a `group:` prefix in
  // `savingId` only to keep single-flight saving state shared with the
  // per-feature controls — group ids and feature ids never collide today, but
  // this keeps that assumption from mattering.
  const handleGroupToggle = async (group) => {
    if (!group?.id || savingId) return;
    const enabled = !group.enabled;
    const savingKey = `group:${group.id}`;
    setSavingId(savingKey);

    const result = await updateInstanceFeatureGroup(group.id, enabled, { silent: true }).catch((err) => {
      toast.error(err.message || `Could not update ${group.label}`);
      return null;
    });

    if (result) publishInstanceFeatures(result.features, { groups: result.groups, domains: result.domains });
    setSavingId(null);
  };

  const handleEidoverseInstall = async (feature, worldsRepoUrl, worldsBranch) => {
    if (savingId || !worldsRepoUrl) return false;
    setSavingId(feature.id);
    const result = await installEidoverseFeature(worldsRepoUrl, { silent: true }, worldsBranch ?? '').catch((err) => {
      toast.error(err.message || 'Could not install Eidoverse Worlds');
      return null;
    });

    if (result) {
      publishInstanceFeatures(result.features, { featureId: feature.id, enabled: true });
      toast.success('Eidoverse Worlds is installed and ready to start');
    }
    setSavingId(null);
    return Boolean(result);
  };

  const handleEidoverseSourceUpdate = async (feature, worldsRepoUrl, worldsBranch) => {
    if (savingId || !worldsRepoUrl || !isGitHubRepoUrl(worldsRepoUrl)) return false;
    setUpdatingEidoverseSource(true);
    setSavingId(feature.id);
    const result = await updateEidoverseWorldsSource(worldsRepoUrl, { silent: true }, worldsBranch ?? '').catch((err) => {
      toast.error(err.message || 'Could not update the Eidoverse Worlds source');
      return null;
    });

    if (result) {
      publishInstanceFeatures(result.features, { featureId: feature.id, enabled: feature.enabled });
      toast.success('Eidoverse Worlds source saved. Update or restart the managed app to reload the runtime.');
    }
    setUpdatingEidoverseSource(false);
    setSavingId(null);
    return Boolean(result);
  };

  const handleEidoverseRecheck = () => {
    if (recheckingEidoverse) return;
    setRecheckingEidoverse(true);
    reload()
      .catch((err) => toast.error(err.message || 'Could not recheck Eidoverse requirements'))
      .finally(() => setRecheckingEidoverse(false));
  };

  if (error) {
    return (
      <div className="space-y-3 max-w-3xl">
        <p role="alert" className="text-sm text-port-error">{error.message || 'Failed to load instance features'}</p>
        <button
          type="button"
          onClick={reload}
          className="inline-flex items-center justify-center min-h-[44px] px-3 text-sm bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  if (features === null) return <PageSkeleton header="none" label="Loading instance features" cards={3} sidebar={false} />;

  // Ungrouped features render unchanged, one card each. A grouped feature
  // renders once, as part of its group's card, at the position of the first
  // member the registry lists — so the overall order still follows the
  // registry. When the group's own record isn't in `groups` (still loading,
  // or a response that carries `features` but an empty/missing `groups`
  // list), fall back to rendering each member as its own ungrouped card
  // instead of a group row with nothing to key off — a feature must never
  // vanish from the tab just because its group's metadata didn't load.
  const groupsById = new Map((groups || []).map((group) => [group.id, group]));
  const renderedGroupIds = new Set();
  const rows = [];
  for (const feature of features) {
    if (feature.group && groupsById.has(feature.group)) {
      if (renderedGroupIds.has(feature.group)) continue;
      renderedGroupIds.add(feature.group);
      rows.push({ kind: 'group', group: groupsById.get(feature.group), members: features.filter((f) => f.group === feature.group) });
    } else {
      rows.push({ kind: 'feature', feature });
    }
  }

  const renderFeatureCard = (feature) => {
    const hint = sourceHint(feature);
    const isEidoverse = feature.id === 'eidoverse';
    // Rigging's "configured" state is a machine-local runtime rather than a
    // config file, so its row carries the probe's answer (installed/absent, the
    // resolved interpreter, the module version, the install command).
    const isRigging = feature.id === 'rigging';
    const setup = isEidoverse ? feature.setup : null;
    const needsInstall = isEidoverse && setup?.installed !== true;
    const worldsBrowseUrl = githubBrowseUrl(setup?.worldsRepoUrl);
    const launchUrl = setup?.appId ? EIDOVERSE_SOLO_PATH : null;
    return (
      <div
        key={feature.id}
        className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 bg-port-card border border-port-border rounded-lg p-4"
      >
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-port-text">{feature.label}</h3>
          <p className="text-sm text-port-text-muted mt-1">{feature.description}</p>
          <p className={`text-xs mt-2 ${feature.enabled ? 'text-port-success' : 'text-port-text-muted'}`}>
            {needsInstall
              ? (setup?.partial ? 'Installation needs to be resumed' : 'Not installed')
              : (feature.enabled
                ? 'Active on this instance'
                : (isEidoverse ? 'Installed but disabled on this instance' : 'Not used on this instance'))}
          </p>
          {hint && !isRigging && <p className="text-xs text-port-text-muted mt-1">{hint}</p>}
          {/* Rigging's own card states the runtime's status precisely; the
              generic "no <label> instance is configured" hint would talk about
              an integration this feature does not have. */}
          {isRigging && <RiggingRuntimeCard enabled={feature.enabled} />}
          {feature.id === 'docker-containment' && feature.enabled && <DockerContainmentCard />}
          {feature.id === 'stitch-loop' && feature.enabled && <StitchReportingCard />}
          {setup?.installed && (
            <div className="flex flex-wrap items-center gap-3 mt-3 text-xs">
              {worldsBrowseUrl && (
                <a className="text-port-accent hover:text-port-text transition-colors" href={worldsBrowseUrl} target="_blank" rel="noreferrer">
                  Worlds repository
                </a>
              )}
              {setup.appId && (
                <Link className="text-port-accent hover:text-port-text transition-colors" to={`/apps/${setup.appId}`}>
                  Manage app
                </Link>
              )}
              {feature.enabled && setup.runtimeStatus === 'online' && launchUrl && (
                <a className="text-port-accent hover:text-port-text transition-colors" href={launchUrl} target="_blank" rel="noreferrer">
                  Open world
                </a>
              )}
              {feature.enabled && setup.runtimeStatus !== 'online' && (
                <span className="text-port-text-muted">Start it from the managed app to enter the world.</span>
              )}
            </div>
          )}
        </div>
        {needsInstall ? (
          <button
            type="button"
            onClick={() => setEidoverseDrawerOpen(true)}
            disabled={savingId !== null}
            className="port-btn port-btn-primary shrink-0 min-h-[44px]"
          >
            {setup?.partial ? 'Resume install' : 'Install & enable'}
          </button>
        ) : (
          <div className="flex items-center gap-3 shrink-0">
            {isEidoverse && (
              <button
                type="button"
                onClick={() => setEidoverseDrawerOpen(true)}
                disabled={savingId !== null}
                className="port-btn port-btn-secondary shrink-0 min-h-[44px]"
              >
                Configure source
              </button>
            )}
            <ToggleSwitch
              enabled={feature.enabled}
              onChange={() => handleToggle(feature)}
              disabled={savingId !== null}
              ariaLabel={`${feature.label} on this instance`}
              className="mt-1"
            />
          </div>
        )}
      </div>
    );
  };

  // Settings > Features renders groups (#40): a group row with its own toggle,
  // member rows beneath it showing effective state and a three-way override
  // control. `group` can be undefined for one render if `groups` hasn't loaded
  // yet even though `features` has (they load together in practice) — render
  // nothing rather than crash on a lookup miss.
  const renderGroupCard = (group, members) => {
    if (!group) return null;
    return (
      <div key={`group-${group.id}`} className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-port-text">{group.label}</h3>
            <p className="text-sm text-port-text-muted mt-1">{group.description}</p>
            <p className={`text-xs mt-2 ${group.enabled ? 'text-port-success' : 'text-port-text-muted'}`}>
              {group.enabled
                ? 'Group active — each member below follows its own state'
                : 'Group off — members stay hidden unless individually overridden to On'}
            </p>
          </div>
          <ToggleSwitch
            enabled={group.enabled}
            onChange={() => handleGroupToggle(group)}
            disabled={savingId !== null}
            ariaLabel={`${group.label} feature group`}
            className="mt-1"
          />
        </div>
        <div className="pl-4 border-l border-port-border space-y-3">
          {members.map((feature) => {
            const hint = sourceHint(feature);
            const override = overrideOf(feature);
            return (
              <div key={feature.id} className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="min-w-0">
                  <h4 className="text-sm font-medium text-port-text">{feature.label}</h4>
                  <p className="text-xs text-port-text-muted mt-0.5">{feature.description}</p>
                  <p className={`text-xs mt-1 ${feature.enabled ? 'text-port-success' : 'text-port-text-muted'}`}>
                    {feature.enabled ? 'Active on this instance' : 'Not used on this instance'}
                    {feature.source === 'group-off' && ' — hidden by the group toggle above'}
                  </p>
                  {hint && <p className="text-xs text-port-text-muted mt-1">{hint}</p>}
                </div>
                <div
                  role="group"
                  aria-label={`${feature.label} override`}
                  className="inline-flex gap-1 rounded-lg border border-port-border p-1 shrink-0"
                >
                  <SourceChoiceButton
                    active={override === 'inherit'}
                    ariaLabel={`Inherit (${feature.label})`}
                    disabled={savingId !== null}
                    onClick={() => handleOverrideChange(feature, 'inherit')}
                  >
                    Inherit
                  </SourceChoiceButton>
                  <SourceChoiceButton
                    active={override === 'on'}
                    ariaLabel={`On (${feature.label})`}
                    disabled={savingId !== null}
                    onClick={() => handleOverrideChange(feature, 'on')}
                  >
                    On
                  </SourceChoiceButton>
                  <SourceChoiceButton
                    active={override === 'off'}
                    ariaLabel={`Off (${feature.label})`}
                    disabled={savingId !== null}
                    onClick={() => handleOverrideChange(feature, 'off')}
                  >
                    Off
                  </SourceChoiceButton>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const eidoverseFeature = features.find((feature) => feature.id === 'eidoverse') || null;

  return (
    <div className="space-y-6 max-w-3xl">
      {Array.isArray(domains) && domains.length > 0 && (
        <section aria-labelledby="sidebar-domains-heading" className="space-y-3">
          <div>
            <h2 id="sidebar-domains-heading" className="text-lg font-semibold text-port-text">Sidebar domains</h2>
            <p className="text-sm text-port-text-muted mt-1">
              Choose which optional domains appear in the sidebar and the ⌘K palette. Hiding a domain only changes navigation visibility — background sync, reminders, metrics, and direct links stay active.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {domains.map((domain) => (
              <div
                key={domain.id}
                className="flex items-start justify-between gap-4 bg-port-card border border-port-border rounded-lg p-3.5"
              >
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-port-text">{domain.label}</h3>
                  <p className="text-xs text-port-text-muted mt-1">{domain.description}</p>
                  <p className={`text-xs mt-1.5 ${domain.enabled ? 'text-port-success' : 'text-port-text-muted'}`}>
                    {domain.enabled ? 'Shown in navigation' : 'Hidden from navigation'}
                  </p>
                </div>
                <ToggleSwitch
                  enabled={domain.enabled}
                  onChange={() => handleDomainToggle(domain)}
                  disabled={savingId !== null}
                  ariaLabel={`Show ${domain.label} in navigation`}
                  className="mt-1 shrink-0"
                />
              </div>
            ))}
          </div>
        </section>
      )}

      <div>
        <h2 className="text-lg font-semibold text-port-text">Instance features</h2>
        <p className="text-sm text-port-text-muted mt-1">
          Choose which optional PortOS features this install actively uses. A disabled feature drops out of the sidebar and the ⌘K palette, and stops contributing passive metrics, reminders, and proactive prompts — its pages stay reachable by direct link.
        </p>
      </div>

      <div className="space-y-3">
        {rows.map((row) => (
          row.kind === 'group' ? renderGroupCard(row.group, row.members) : renderFeatureCard(row.feature)
        ))}
        {features.length === 0 && (
          <div className="bg-port-card border border-port-border rounded-lg p-4 text-sm text-port-text-muted">
            No optional features are registered for this version of PortOS.
          </div>
        )}
      </div>

      <EidoverseSetupDrawer
        open={eidoverseDrawerOpen}
        onClose={() => setEidoverseDrawerOpen(false)}
        feature={eidoverseFeature}
        saving={savingId !== null}
        updatingSource={updatingEidoverseSource}
        rechecking={recheckingEidoverse}
        onInstall={handleEidoverseInstall}
        onUpdateSource={handleEidoverseSourceUpdate}
        onRecheck={handleEidoverseRecheck}
      />
    </div>
  );
}

export default InstanceFeaturesTab;
