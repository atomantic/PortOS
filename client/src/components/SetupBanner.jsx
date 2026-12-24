// Shows onboarding and setup progress above page content.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CircleAlert } from './icons';
import { useLocation, useNavigate } from '../lib/router/index.js';
import { isFirstRunCardVisible, subscribeFirstRunCardVisible } from '../lib/firstRunMissions.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { getCapabilities } from '../services/apiAppShell.js';
import { safeReadJsonSession, safeWriteJsonSession } from '../lib/safeStorage.js';
import { AdvisoryBanner, useRegisterGlobalAdvisory } from './GlobalAdvisoryBar.jsx';

const setupIsIncomplete = data => data?.setup?.complete === false;
const CAPABILITY_EVENTS = ['capabilities:changed'];
const DISMISSED_KEY = 'portos-setup-banner-dismissed';

export default function SetupBanner() {
  const [dismissed, setDismissed] = useState(() => safeReadJsonSession(DISMISSED_KEY));
  const firstRunCardVisible = useSyncExternalStore(
    subscribeFirstRunCardVisible,
    isFirstRunCardVisible,
  );
  const navigate = useNavigate();
  const location = useLocation();

  const onSetupPage = /^\/capabilities\/?$/.test(location.pathname);
  const suppressedByFirstRunCard = location.pathname === '/' && firstRunCardVisible;
  const wasOnSetupPage = useRef(onSetupPage);
  const started = useRef(false);
  const { data: setupState, refetch } = useSocketResource(() => {
    const read = () => getCapabilities({ silent: true });
    if (started.current) return read();
    started.current = true;
    return readShellBootstrap('setup', read);
  }, {
    namespace: 'readiness',
    events: CAPABILITY_EVENTS,
    subscribeWhen: setupIsIncomplete,
  });

  useEffect(() => {
    if (wasOnSetupPage.current && !onSetupPage) void refetch();
    wasOnSetupPage.current = onSetupPage;
  }, [onSetupPage, refetch]);

  const setup = setupState?.setup;
  const caps = Array.isArray(setupState?.capabilities) ? setupState.capabilities : [];
  const network = caps.find((entry) => entry.id === 'network');
  const providers = caps.find((entry) => entry.id === 'providers');
  const nextNetwork = setupState?.network?.setup?.nextStep;
  const nextNetworkStep = nextNetwork?.title;
  // A dismissal belongs to the exact state the user postponed. Re-show after
  // progress (or a newly discovered blocker) even when both top-level booleans
  // remain false—for example, installing a CLI but still needing to sign in.
  const signature = [
    network?.setupComplete === true,
    nextNetwork?.id || '',
    network?.summary || '',
    providers?.setupComplete === true,
    providers?.summary || '',
  ].join(':');
  const active = Boolean(
    setup && !setup.complete && !onSetupPage && !suppressedByFirstRunCard && dismissed !== signature,
  );

  const missing = [];
  if (network?.setupComplete !== true) missing.push(nextNetworkStep || 'Tailscale HTTPS');
  if (providers?.setupComplete !== true) missing.push('a ready AI provider');
  const message = active
    ? (missing.length > 0
      ? `Finish setup: ${missing.join(' and ')}.`
      : `${setup.remaining} setup ${setup.remaining === 1 ? 'step needs' : 'steps need'} attention.`)
    : '';

  const dismiss = () => {
    safeWriteJsonSession(DISMISSED_KEY, signature);
    setDismissed(signature);
  };

  const actions = (
    <div className="flex flex-row items-center gap-1.5 sm:gap-2">
      <button
        type="button"
        onClick={() => navigate('/capabilities')}
        className="min-h-[44px] whitespace-nowrap rounded bg-port-warning px-2.5 py-2 text-xs font-medium text-black hover:bg-port-warning/80 sm:px-3 pointer-fine:lg:min-h-0 lg:py-1"
      >
        Review setup
      </button>
      <button
        type="button"
        onClick={dismiss}
        className="min-h-[44px] whitespace-nowrap rounded bg-gray-600 px-2.5 py-2 text-xs text-white hover:bg-gray-500 sm:px-3 pointer-fine:lg:min-h-0 lg:py-1"
      >
        Later
      </button>
    </div>
  );

  const coordinated = useRegisterGlobalAdvisory(
    'setup-incomplete',
    active
      ? {
          severity: 'warning',
          order: 50,
          tone: 'warning',
          icon: CircleAlert,
          role: 'status',
          testId: 'setup-banner',
          content: <span className="leading-snug">{message}</span>,
          actions,
        }
      : null,
  );

  if (!active || coordinated) return null;

  return (
    <div className="shrink-0 px-3 pt-1 print:hidden">
      <AdvisoryBanner
        tone="warning"
        icon={CircleAlert}
        role="status"
        testId="setup-banner"
        actions={actions}
      >
        <span className="leading-snug">{message}</span>
      </AdvisoryBanner>
    </div>
  );
}
