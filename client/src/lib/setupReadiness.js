// Shared setup-readiness classification and live capability hook for onboarding surfaces.

import { useRef } from 'react';
import { useSocketResource } from '../hooks/useSocketResource';
import { getCapabilities } from '../services/apiAppShell.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';

const CAPABILITY_EVENTS = ['capabilities:changed'];
const setupIsIncomplete = (data) => data?.setup?.complete === false;

export function isCapabilityComplete(entry) {
  if (!entry) return false;
  if (entry.setupComplete === true) return true;
  if (entry.setupComplete === false) return false;
  return entry.status === 'ok';
}

function getMissingStepLabel(entry, setupState) {
  if (entry.id === 'network') {
    return setupState?.network?.setup?.nextStep?.title || 'Tailscale HTTPS';
  }
  if (entry.id === 'providers') {
    return 'a ready AI provider';
  }
  return entry.label || entry.id;
}

export function classifySetupReadiness(setupState) {
  const setup = setupState?.setup ?? null;
  const capabilities = Array.isArray(setupState?.capabilities) ? setupState.capabilities : [];
  const required = capabilities.filter((entry) => entry?.setupRequired === true);
  const optional = capabilities.filter((entry) => entry?.setupRequired !== true);
  const missingRequired = required.filter((entry) => !isCapabilityComplete(entry));

  const nextNetwork = setupState?.network?.setup?.nextStep ?? null;
  const providersEntry = capabilities.find((entry) => entry?.id === 'providers') ?? null;
  const networkEntry = capabilities.find((entry) => entry?.id === 'network') ?? null;

  const missingLabels = missingRequired.map((entry) => getMissingStepLabel(entry, setupState));

  // Build the dismissal signature strictly from required capabilities so optional
  // capabilities (such as Tailscale when setupRequired is false) never re-trigger
  // or invalidate a dismissed setup banner.
  const dismissSignature = required
    .map((entry) => [
      entry.id,
      isCapabilityComplete(entry),
      entry.id === 'network' ? (nextNetwork?.id || '') : '',
      entry.summary || '',
    ].join(':'))
    .join('|');

  const isSetupComplete = setup ? setup.complete === true : false;
  const remaining = typeof setup?.remaining === 'number' ? setup.remaining : missingRequired.length;
  const hasIncompleteRequired = Boolean(setup && !isSetupComplete);

  const bannerMessage = !hasIncompleteRequired
    ? ''
    : missingLabels.length > 0
      ? `Finish setup: ${missingLabels.join(' and ')}.`
      : `${remaining} setup ${remaining === 1 ? 'step needs' : 'steps need'} attention.`;

  const providersRequired = providersEntry ? providersEntry.setupRequired !== false : true;
  const networkRequired = networkEntry?.setupRequired === true;

  return {
    setup,
    capabilities,
    required,
    optional,
    missingRequired,
    missingLabels,
    dismissSignature,
    isSetupComplete,
    remaining,
    hasIncompleteRequired,
    bannerMessage,
    providers: {
      entry: providersEntry,
      ready: isCapabilityComplete(providersEntry),
      required: providersRequired,
      optional: !providersRequired,
      settingsPath: providersEntry?.settingsPath || '/ai/presets',
    },
    network: {
      entry: networkEntry,
      ready: isCapabilityComplete(networkEntry),
      required: networkRequired,
      optional: !networkRequired,
      settingsPath: '/capabilities',
      nextStep: nextNetwork,
    },
  };
}

export function useSetupReadiness({ consumer = null, subscribeWhenIncomplete = false } = {}) {
  const started = useRef(false);
  const resource = useSocketResource(() => {
    const read = () => getCapabilities({ silent: true });
    if (started.current) return read();
    started.current = true;
    return consumer ? readShellBootstrap('setup', read, consumer) : readShellBootstrap('setup', read);
  }, {
    namespace: 'readiness',
    events: CAPABILITY_EVENTS,
    ...(subscribeWhenIncomplete ? { subscribeWhen: setupIsIncomplete } : {}),
  });

  return {
    ...resource,
    setupState: resource.data,
    readiness: classifySetupReadiness(resource.data),
  };
}
