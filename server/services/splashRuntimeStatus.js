/** Combines Splash readiness on the default loopback endpoint with PortOS process ownership. */

import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { SPLASH_ORIGIN } from '../lib/splashRuntime.js';
import { probeSplashEndpoint, SPLASH_UNSUPPORTED_REASON, supportsManagedSplash } from './splashManagedRuntime.js';
import { getSplashManagedState } from './splashServerManager.js';

export async function getSplashRuntimeStatus({ includeLogs = true, ...host } = {}) {
  if (!usesInstallSidecars()) return { supported: false, endpoint: null, recentLogs: [], state: 'unavailable', reason: ISOLATED_SIDECARS_REASON };
  const supported = await supportsManagedSplash(host);
  const base = { supported, endpoint: `${SPLASH_ORIGIN}/v1` };
  if (!supported) return { ...base, recentLogs: [], state: 'unsupported', reason: SPLASH_UNSUPPORTED_REASON };
  // Splash serves one model. Read the managed selection first so the probe picks
  // that model, not the default, when /v1/models also lists an alias.
  const managedState = await getSplashManagedState({ includeLogs });
  const endpointState = await probeSplashEndpoint(managedState.selectedModel || undefined);
  const status = { ...base, ...managedState, ...endpointState };
  if (managedState.managed) {
    if (endpointState.state === 'external' && endpointState.model === managedState.selectedModel) return { ...status, state: 'running' };
    return { ...status, state: managedState.startTimedOut ? 'not-ready' : 'starting' };
  }
  if (endpointState.state === 'missing' && managedState.installed === true) return { ...status, state: 'stopped' };
  return status;
}
