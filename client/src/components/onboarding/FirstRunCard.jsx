import { useCallback, useContext, useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from '../../lib/router/index.js';
import {
  ArrowRight, Brain, Clapperboard, ListChecks, Monitor, Sparkles, X,
} from '../icons';
import Modal from '../ui/Modal.jsx';
import { PasswordRiskBlocksWelcome } from '../PasswordRiskWarning.jsx';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import GettingStarted from './GettingStarted.jsx';
import { acknowledgeGettingStarted, getGettingStarted, presentGettingStarted } from '../../services/apiAppShell.js';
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
  featuresToEnable,
  parseFirstRunQueryParam,
  shouldShowFirstRunCard,
} from '../../lib/firstRunMissions.js';
import { safeReadSession, safeWriteSession } from '../../lib/safeStorage.js';
import { getSettings, updateInstanceFeature, updateSettings } from '../../services/apiSystem.js';

const MISSION_ICONS = { Brain, Clapperboard, ListChecks, Monitor };

const dismissSession = () => safeWriteSession(FIRST_RUN_SESSION_KEY, '1');

export function MissionCard() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { features } = useInstanceFeatures();
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [hideSetting, setHideSetting] = useState(false);
  const [sessionDismissed, setSessionDismissed] = useState(
    () => safeReadSession(FIRST_RUN_SESSION_KEY) === '1',
  );
  const [busy, setBusy] = useState(false);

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

  const hideForSession = useCallback(() => {
    dismissSession();
    setSessionDismissed(true);
  }, []);

  const persistChoice = useCallback(() => (
    updateSettings({ [FIRST_RUN_HIDE_SETTING]: true }, { silent: true })
      .then(() => setHideSetting(true))
  ), []);

  useEscapeKey(visible && !busy, hideForSession);

  const pickMission = (mission) => {
    if (busy || !mission) return;
    setBusy(true);
    const ids = featuresToEnable(mission, features);
    ids.reduce(
      (chain, id) => chain.then(() => updateInstanceFeature(id, true, { silent: true })),
      Promise.resolve(null),
    )
      .then((result) => {
        if (result?.features) publishInstanceFeatures(result.features);
      })
      .catch((err) => {
        toast.error(err.message || 'Could not enable those features');
      })
      .then(persistChoice)
      .catch((err) => {
        toast.error(err.message || 'Could not save that preference');
      })
      .finally(() => {
        hideForSession();
        navigate(mission.to);
      });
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

  return (
    <section
      aria-labelledby="first-run-heading"
      className="bg-port-card border border-port-accent/40 rounded-xl p-3 sm:p-5"
    >
      <div className="flex items-start gap-2 sm:gap-3">
        <Sparkles size={18} className="text-port-accent shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <h2 id="first-run-heading" className="text-base font-semibold text-white">
            Where do you want to start?
          </h2>
          <p className="hidden sm:block mt-1 text-sm text-gray-400">
            Pick a mission to turn on that slice of PortOS and jump in. Exploring
            on your own or picking a mission hides this on future visits. Pressing
            escape just hides it for this session.
          </p>
        </div>
        <button
          type="button"
          onClick={hideForSession}
          disabled={busy}
          aria-label="Dismiss for this session"
          title="Dismiss for this session"
          className="inline-flex items-center justify-center p-1 rounded text-gray-500 hover:text-white hover:bg-port-border/60 disabled:opacity-50 min-h-[44px] min-w-[44px]"
        >
          <X size={14} />
        </button>
      </div>

      <div className="mt-2 sm:mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-1.5 sm:gap-3">
        {FIRST_RUN_MISSIONS.map((mission) => {
          const Icon = MISSION_ICONS[mission.icon] || Sparkles;
          return (
            <button
              key={mission.id}
              type="button"
              onClick={() => pickMission(mission)}
              disabled={busy}
              className="flex items-center sm:items-start gap-2 text-left p-2 sm:p-3 rounded-lg border border-port-border hover:border-port-accent transition-colors disabled:opacity-50 min-h-[40px]"
            >
              <Icon size={16} className="text-port-accent shrink-0 mt-0.5" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-white">{mission.label}</span>
                <span className="hidden sm:block text-xs text-gray-500 mt-0.5">{mission.description}</span>
              </span>
              <ArrowRight size={14} className="text-port-accent shrink-0 mt-0.5" />
            </button>
          );
        })}
      </div>

      <div className="mt-2 sm:mt-4 flex flex-wrap items-center gap-3 text-sm">
        <button
          type="button"
          onClick={exploreOnOwn}
          disabled={busy}
          className="text-gray-400 hover:text-white disabled:opacity-50"
        >
          Explore on my own
        </button>
        <button
          type="button"
          onClick={hideForever}
          disabled={busy}
          className="text-gray-400 hover:text-white disabled:opacity-50"
        >
          Don&apos;t show this again
        </button>
      </div>
    </section>
  );
}

function DashboardGuide() {
  const passwordRisk = useContext(PasswordRiskBlocksWelcome);
  const [welcomeAvailable, setWelcomeAvailable] = useState(false);
  const [offer, setOffer] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (passwordRisk === null || offer) return;
    const controller = new AbortController();
    const options = { silent: true, hostControlOptional: true, signal: controller.signal };
    async function discover() {
      if (passwordRisk) {
        // Show the button without reserving the welcome while the user might
        // leave the dashboard to set a password.
        const { welcome } = await getGettingStarted(true, options);
        if (!controller.signal.aborted) setWelcomeAvailable(welcome);
        return;
      }
      const presentation = await presentGettingStarted({}, options);
      if (controller.signal.aborted) return;
      setWelcomeAvailable(false);
      if (!presentation.welcome && !presentation.suggestions.length) return;
      setOffer(presentation);
      setOpen(presentation.welcome);
    }
    // Unavailable observations stay out of dashboard suggestions. The permanent
    // Setup page owns the retry and error UI.
    discover().catch(() => {});
    return () => controller.abort();
  }, [offer, passwordRisk]);
  const presentationId = offer?.presentationId;
  useEffect(() => {
    if (presentationId) acknowledgeGettingStarted(presentationId, { silent: true }).catch(() => {});
  }, [presentationId]);
  // GettingStarted re-reads recipe decisions and reconciles the offer through onRecipes.
  useSocketEvent('onboarding:changed', ({ id }) => setOffer(current => current && ({
    ...current, suggestions: current.suggestions.filter(suggested => suggested !== id),
  })));
  const reconcile = useCallback(recipes => {
    setOffer(current => {
      if (!current) return current;
      const suggestions = current.suggestions.filter(id => recipes.some(row => row.id === id &&
        ['partly_set_up', 'not_set_up'].includes(row.state) && !['not_interested', 'remind_later'].includes(row.decision)));
      return suggestions.length === current.suggestions.length ? current : { ...current, suggestions };
    });
  }, []);
  const welcome = offer?.welcome || welcomeAvailable;
  const count = offer?.suggestions.length ?? 0;
  if (!open && !welcome && !count) return null;
  return <section aria-label="Setup options" className="rounded-xl border border-port-border p-3">
    <button type="button" className="min-h-[44px] rounded border border-port-border px-3 hover:border-port-accent"
      onClick={() => { if (offer) setOpen(true); }}>{welcome ? 'Getting started' : `${count} new setup ${count === 1 ? 'option' : 'options'}`}</button>
    <Modal open={Boolean(offer) && open && passwordRisk === false} onClose={() => setOpen(false)} ariaLabelledBy="welcome-setup-title" size="lg"
      panelClassName="port-opaque-surface bg-port-card border border-port-border rounded-lg p-4 space-y-4">
      <header className="flex items-center justify-between gap-2">
        <h2 id="welcome-setup-title" className="text-lg font-semibold">Getting started</h2>
        <button type="button" className="min-h-[44px] rounded border border-port-border px-3 hover:border-port-accent" onClick={() => setOpen(false)}>Close</button>
      </header>
      <GettingStarted compact quickStart={offer?.welcome} onRecipes={reconcile} onOpenSetup={() => setOpen(false)} />
    </Modal>
  </section>;
}

export default function FirstRunCard() {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  if (pathname !== '/') return null;
  const forced = parseFirstRunQueryParam(params.get(FIRST_RUN_QUERY_PARAM));
  if (forced === true) return <MissionCard />;
  return forced === false ? null : <DashboardGuide />;
}
