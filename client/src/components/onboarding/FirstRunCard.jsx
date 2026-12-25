import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from '../../lib/router/index.js';
import {
  ArrowRight, Brain, Clapperboard, ListChecks, Monitor, Sparkles, X,
} from '../icons';
import { HostSecurityStatus } from '../PasswordRiskWarning.jsx';
import { useSocketResource } from '../../hooks/useSocketResource';
import { getCapabilities } from '../../services/apiAppShell.js';
import { readShellBootstrap } from '../../services/shellBootstrap.js';
import toast from '../ui/Toast';
import useEscapeKey from '../../hooks/useEscapeKey.js';
import {
  publishInstanceFeatures,
  useInstanceFeatures,
} from '../../hooks/useInstanceFeatures.js';
import {
  FIRST_RUN_HIDE_SETTING,
  FIRST_RUN_MISSIONS,
  FIRST_RUN_QUERY_PARAM,
  FIRST_RUN_SESSION_KEY,
  getActiveMissionId,
  missionDomainMap,
  parseFirstRunQueryParam,
  setFirstRunCardVisible,
  shouldShowFirstRunCard,
} from '../../lib/firstRunMissions.js';
import { DASHBOARD_LAYOUT_CHANGED } from '../../constants/events.js';
import { safeReadSession, safeWriteSession } from '../../lib/safeStorage.js';
import { recordManualLayoutPick } from '../../lib/timeWindow.js';
import { setActiveDashboardLayout } from '../../services/apiDashboard.js';
import { getSettings, updateNavDomains, updateSettings } from '../../services/apiSystem.js';

const MISSION_ICONS = { Brain, Clapperboard, ListChecks, Monitor };
const CAPABILITY_EVENTS = ['capabilities:changed'];

const dismissSession = () => safeWriteSession(FIRST_RUN_SESSION_KEY, '1');

function EssentialSetupRow({ dotClass, label, statusText, statusClass, actionLabel, to, accent = false }) {
  return (
    <div className="flex w-full min-w-0 items-center gap-2 rounded-md border border-port-border bg-port-bg/70 px-2.5 py-1.5">
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="text-xs font-medium text-port-text">{label}</span>
        <span className={`font-mono text-[11px] ${statusClass}`}>{statusText}</span>
      </div>
      <Link
        to={to}
        className={`ml-auto inline-flex min-h-[44px] shrink-0 items-center whitespace-nowrap rounded border px-2.5 py-1 text-[11px] font-medium transition-colors pointer-fine:lg:min-h-0 pointer-fine:lg:px-2 pointer-fine:lg:py-0.5 ${
          accent
            ? 'border-port-accent/40 bg-port-accent/15 text-port-accent hover:bg-port-accent/25'
            : 'border-port-border bg-port-card text-port-text hover:border-port-accent'
        }`}
      >
        {actionLabel}
      </Link>
    </div>
  );
}

const HOST_SECURITY_DISPLAY = {
  protected: {
    dotClass: 'bg-port-success',
    statusText: 'Protected',
    statusClass: 'text-port-success',
    actionLabel: 'Review',
    accent: false,
  },
  risk_accepted: {
    dotClass: 'bg-port-warning',
    statusText: 'Risk accepted',
    statusClass: 'text-port-warning',
    actionLabel: 'Set password',
    accent: true,
  },
  unprotected: {
    dotClass: 'bg-port-warning',
    statusText: 'Action needed',
    statusClass: 'text-port-warning',
    actionLabel: 'Set password',
    accent: true,
  },
  checking: {
    dotClass: 'bg-port-text-muted',
    statusText: 'Checking…',
    statusClass: 'text-port-text-muted',
    actionLabel: 'Set password',
    accent: false,
  },
  unknown: {
    dotClass: 'bg-port-text-muted',
    statusText: 'Status unknown',
    statusClass: 'text-port-text-muted',
    actionLabel: 'Set password',
    accent: false,
  },
};

function EssentialSetupChecklist() {
  const hostSecurityStatus = useContext(HostSecurityStatus);
  const started = useRef(false);
  const { data: setupState } = useSocketResource(() => {
    const read = () => getCapabilities({ silent: true });
    if (started.current) return read();
    started.current = true;
    return readShellBootstrap('setup', read, 'first-run');
  }, {
    namespace: 'readiness',
    events: CAPABILITY_EVENTS,
  });

  const caps = Array.isArray(setupState?.capabilities) ? setupState.capabilities : [];
  const providers = caps.find((entry) => entry.id === 'providers');
  const network = caps.find((entry) => entry.id === 'network');

  const providerReady = providers?.setupComplete === true || providers?.status === 'ok';
  const networkReady = network?.setupComplete === true || network?.status === 'ok';

  const securityStatus = HOST_SECURITY_DISPLAY[hostSecurityStatus] || HOST_SECURITY_DISPLAY.unknown;

  return (
    <div className="mt-3 sm:mt-4 border-t border-port-border/80 pt-3 sm:pt-4">
      <div className="flex flex-col gap-2">
        <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-port-text-muted">
          Essential setup
        </span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <EssentialSetupRow
            dotClass={securityStatus.dotClass}
            label="Host security"
            statusText={securityStatus.statusText}
            statusClass={securityStatus.statusClass}
            actionLabel={securityStatus.actionLabel}
            to="/settings/security"
            accent={securityStatus.accent}
          />
          <EssentialSetupRow
            dotClass={providerReady ? 'bg-port-success' : 'bg-gray-500'}
            label="AI provider"
            statusText={providerReady ? 'Ready' : 'Not connected'}
            statusClass={providerReady ? 'text-port-success' : 'text-gray-400'}
            actionLabel={providerReady ? 'Manage' : 'Connect provider'}
            to={providers?.settingsPath || '/ai/presets'}
          />
          <EssentialSetupRow
            dotClass={networkReady ? 'bg-port-success' : 'bg-gray-600'}
            label="Tailscale HTTPS"
            statusText={networkReady ? 'Ready' : 'Optional'}
            statusClass={networkReady ? 'text-port-success' : 'text-gray-500'}
            actionLabel={networkReady ? 'Manage' : 'Configure'}
            to="/capabilities"
          />
        </div>
      </div>
    </div>
  );
}

export function MissionCard() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { domains, reload } = useInstanceFeatures();
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [hideSetting, setHideSetting] = useState(false);
  const [sessionDismissed, setSessionDismissed] = useState(
    () => safeReadSession(FIRST_RUN_SESSION_KEY) === '1',
  );
  const [busy, setBusy] = useState(false);
  const [layoutRetry, setLayoutRetry] = useState(null);

  useEffect(() => {
    let active = true;
    getSettings({ silent: true })
      .then((settings) => {
        if (!active) return;
        setHideSetting(settings?.[FIRST_RUN_HIDE_SETTING] === true);
        setSettingsLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setHideSetting(false);
        setSettingsLoaded(true);
      });
    return () => { active = false; };
  }, []);

  const queryForce = parseFirstRunQueryParam(searchParams.get(FIRST_RUN_QUERY_PARAM));
  const visible = shouldShowFirstRunCard({
    pathname,
    queryForce,
    settingsLoaded,
    hideSetting,
    sessionDismissed,
  });

  // Suppress SetupBanner while the inline checklist is visible or resolving initial settings on /.
  const suppressesBanner = visible || (
    pathname === '/' && queryForce !== false && !sessionDismissed && !settingsLoaded
  );
  useEffect(() => {
    setFirstRunCardVisible(suppressesBanner);
    return () => setFirstRunCardVisible(false);
  }, [suppressesBanner]);

  const hideForSession = useCallback(() => {
    dismissSession();
    setSessionDismissed(true);
  }, []);

  const persistChoice = useCallback(() => (
    updateSettings({ [FIRST_RUN_HIDE_SETTING]: true }, { silent: true })
      .then(() => setHideSetting(true))
  ), []);

  useEscapeKey(visible && !busy, hideForSession);

  const activateMissionLayout = async (mission) => {
    if (mission.layoutId) {
      await setActiveDashboardLayout(mission.layoutId);
      recordManualLayoutPick(mission.layoutId);
      window.dispatchEvent(new CustomEvent(DASHBOARD_LAYOUT_CHANGED));
    }
    await persistChoice().catch(() => null);
    setLayoutRetry(null);
    hideForSession();
    toast.success(`Showing the ${mission.label} sections. Change this in Settings → Features.`);
    navigate(mission.to);
  };

  const retryMissionLayout = async () => {
    if (busy || !layoutRetry) return;
    const { mission } = layoutRetry;
    setBusy(true);
    try {
      await activateMissionLayout(mission);
    } catch (err) {
      const message = err?.message || 'Could not switch dashboard layout';
      setLayoutRetry({ mission, error: message });
      if (!err?.toasted) {
        toast.error(`Could not switch dashboard layout: ${message}`);
      }
      setBusy(false);
    }
  };

  const continueAfterLayoutFailure = () => {
    if (busy || !layoutRetry) return;
    const { mission } = layoutRetry;
    setLayoutRetry(null);
    hideForSession();
    navigate(mission.to);
  };

  const pickMission = async (mission) => {
    if (busy || !mission) return;
    if (layoutRetry?.mission.id === mission.id) {
      await retryMissionLayout();
      return;
    }
    setBusy(true);
    setLayoutRetry(null);
    let result;
    try {
      result = await updateNavDomains(missionDomainMap(mission), { silent: true });
    } catch (err) {
      toast.error(err.message || 'Could not update those domains');
      setBusy(false);
      reload().catch(() => null);
      return;
    }
    if (result?.features) {
      publishInstanceFeatures(result.features, { groups: result.groups, domains: result.domains });
    }
    try {
      await activateMissionLayout(mission);
    } catch (err) {
      const message = err?.message || 'Could not switch dashboard layout';
      setLayoutRetry({ mission, error: message });
      if (!err?.toasted) {
        toast.error(`${mission.label} sections updated, but switching the dashboard layout failed: ${message}`);
      }
      setBusy(false);
    }
  };

  const exploreOnOwn = () => {
    if (busy) return;
    setBusy(true);
    persistChoice()
      .then(hideForSession)
      .catch((err) => {
        toast.error(err.message || 'Could not save that preference');
      })
      .finally(() => setBusy(false));
  };

  const hideForever = () => {
    if (busy) return;
    setBusy(true);
    persistChoice()
      .then(() => {
        hideForSession();
      })
      .catch((err) => {
        toast.error(err.message || 'Could not save that preference');
      })
      .finally(() => setBusy(false));
  };

  if (!visible) return null;

  const activeMissionId = getActiveMissionId(domains);

  return (
    <section
      aria-labelledby="first-run-heading"
      className="rounded-xl border border-port-accent/35 bg-port-card p-3 sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="first-run-heading" className="text-base font-semibold text-white">
            Where do you want to start?
          </h2>
          <p className="mt-0.5 text-xs text-gray-400">
            Pick a mission to open its first page and show only its sections in the sidebar and ⌘K. Nothing is turned off,
            and you can bring sections back in Settings → Features. You can also finish essential setup below.
          </p>
        </div>
        <button
          type="button"
          onClick={hideForSession}
          disabled={busy}
          aria-label="Dismiss for this session"
          title="Dismiss for this session"
          className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded p-1 text-gray-500 hover:bg-port-border/60 hover:text-white disabled:opacity-50 pointer-fine:lg:min-h-0 pointer-fine:lg:min-w-0 pointer-fine:lg:p-1.5"
        >
          <X size={16} />
        </button>
      </div>

      <div className="mt-3 sm:mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-3 lg:grid-cols-4">
        {FIRST_RUN_MISSIONS.map((mission) => {
          const Icon = MISSION_ICONS[mission.icon] || Sparkles;
          const isActiveMission = activeMissionId === mission.id;
          return (
            <button
              key={mission.id}
              type="button"
              onClick={() => pickMission(mission)}
              disabled={busy}
              aria-pressed={isActiveMission || undefined}
              className={`group flex flex-row items-center gap-3 rounded-lg border p-3 text-left transition-colors disabled:opacity-50 sm:flex-col sm:items-stretch sm:justify-between sm:p-3.5 ${
                isActiveMission
                  ? 'border-port-accent bg-port-accent/10'
                  : 'border-port-border bg-port-bg/80 hover:border-port-accent/60 hover:bg-port-accent/5'
              }`}
            >
              <div className="flex shrink-0 items-center justify-between sm:w-full">
                <span className="flex h-7 w-7 items-center justify-center rounded border border-port-accent/25 bg-port-accent/10 text-port-accent">
                  <Icon size={16} aria-hidden="true" />
                </span>
                {isActiveMission ? (
                  <span className="hidden font-mono text-[11px] font-medium text-port-accent sm:inline">
                    Active
                  </span>
                ) : (
                  <ArrowRight size={14} className="hidden text-port-accent transition-transform group-hover:translate-x-0.5 sm:block" aria-hidden="true" />
                )}
              </div>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-white transition-colors group-hover:text-port-accent sm:text-sm">
                  {mission.label}
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-gray-400">
                  {mission.description}
                </span>
              </span>
              {isActiveMission ? (
                <span className="shrink-0 font-mono text-[11px] font-medium text-port-accent sm:hidden">
                  Active
                </span>
              ) : (
                <ArrowRight size={14} className="shrink-0 text-port-accent sm:hidden" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      {layoutRetry && (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 px-3 py-2.5 text-xs"
        >
          <p className="min-w-0 flex-1 text-port-text">
            <span className="font-medium text-port-warning">{layoutRetry.mission.label} sections are active</span>
            {`, but switching to its dashboard layout failed (${layoutRetry.error}).`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={retryMissionLayout}
              disabled={busy}
              className="rounded border border-port-warning/50 bg-port-warning/20 px-2.5 py-1 font-medium text-white transition-colors hover:bg-port-warning/30 disabled:opacity-50"
            >
              Retry layout
            </button>
            <button
              type="button"
              onClick={continueAfterLayoutFailure}
              disabled={busy}
              className="rounded border border-port-border bg-port-card px-2.5 py-1 font-medium text-gray-200 transition-colors hover:border-port-accent hover:text-white disabled:opacity-50"
            >
              Continue anyway
            </button>
          </div>
        </div>
      )}

      <EssentialSetupChecklist />

      <div className="mt-3 sm:mt-4 flex flex-wrap items-center gap-5 text-xs">
        <button
          type="button"
          onClick={exploreOnOwn}
          disabled={busy}
          className="text-gray-400 transition-colors hover:text-port-accent disabled:opacity-50"
        >
          Explore on my own
        </button>
        <button
          type="button"
          onClick={hideForever}
          disabled={busy}
          className="text-gray-500 transition-colors hover:text-gray-300 disabled:opacity-50"
        >
          Don&apos;t show this again
        </button>
      </div>
    </section>
  );
}

export default MissionCard;
