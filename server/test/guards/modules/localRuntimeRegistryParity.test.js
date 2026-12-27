/**
 * Guard: every local-runtime table carries a row for each `LOCAL_RUNTIMES` key (#22862).
 *
 * The tables stay separate because their layers cannot import each other, so this
 * is the one place that lists them. `RUNTIME_BADGE_META` is client code the server
 * may not import: `client/src/lib/providers/providerRuntimeBadges.test.js` holds it
 * to `LOCAL_RUNTIME_LABELS`, which is held to `LOCAL_RUNTIMES` here.
 */
import { describe, expect, it } from 'vitest';
import { LOCAL_RUNTIME_MARKERS } from '../../../lib/aiToolkit/internal/localRuntimeMarkers.js';
import { isInstallSidecarRuntime, LOCAL_RUNTIMES } from '../../../lib/localProviderRuntime.js';
import { PROVIDER_RUNTIME_HARDWARE_REQUIREMENTS } from '../../../lib/systemCapabilities.js';
import { MANAGED_RUNTIME_APPS } from '../../../lib/managedRuntimeApps.js';
import { LOCAL_RUNTIME_LABELS, LOCAL_RUNTIME_MANAGE_URLS } from '../../../lib/modelPinMembership.js';
import { OPENCODE_LOCAL_BASE_PROVIDERS } from '../../../lib/opencodeLocalProviders.js';
import { PROVIDER_GATEWAYS } from '../../../lib/provider/providerGateways.js';
import { CUSTOM_OPENAI_NAMESPACE, SERVICE_DEFINITIONS } from '../../../lib/serviceDefinitions.js';
import { SETUP_RUNTIME_KINDS } from '../../../services/localRuntimeSetup.js';

const RUNTIME_IDS = Object.keys(LOCAL_RUNTIMES).sort();

const gatewayIds = new Set([...PROVIDER_GATEWAYS.map((gateway) => gateway.id), CUSTOM_OPENAI_NAMESPACE]);

describe('local runtime registry parity (#22862)', () => {
  it('the generic hosted namespace has no default endpoint and is not a local runtime', () => {
    expect(OPENCODE_LOCAL_BASE_PROVIDERS[CUSTOM_OPENAI_NAMESPACE].options).not.toHaveProperty('baseURL');
    expect(RUNTIME_IDS).not.toContain(CUSTOM_OPENAI_NAMESPACE);
  });
  it.each([
    ['LOCAL_RUNTIME_LABELS', Object.keys(LOCAL_RUNTIME_LABELS), RUNTIME_IDS],
    ['LOCAL_RUNTIME_MANAGE_URLS', Object.keys(LOCAL_RUNTIME_MANAGE_URLS), RUNTIME_IDS],
    ['LOCAL_RUNTIME_MARKERS', Object.keys(LOCAL_RUNTIME_MARKERS), RUNTIME_IDS],
    ['OPENCODE_LOCAL_BASE_PROVIDERS',
      Object.keys(OPENCODE_LOCAL_BASE_PROVIDERS).filter((id) => !gatewayIds.has(id)), RUNTIME_IDS],
    ['SERVICE_DEFINITIONS localRuntime', SERVICE_DEFINITIONS.flatMap((row) => row.localRuntime ?? []), RUNTIME_IDS],
    ['SETUP_RUNTIME_KINDS', [...SETUP_RUNTIME_KINDS], RUNTIME_IDS],
  ])('%s matches LOCAL_RUNTIMES', (_table, actual, expected) => {
    expect([...actual].sort()).toEqual(expected);
  });

  it('PROVIDER_RUNTIME_HARDWARE_REQUIREMENTS covers every platform-bound runtime', () => {
    const crossPlatform = ['llama', 'lmstudio', 'ollama'];
    expect(Object.keys(PROVIDER_RUNTIME_HARDWARE_REQUIREMENTS).sort())
      .toEqual(RUNTIME_IDS.filter((id) => !crossPlatform.includes(id)));
  });

  it('agrees with MANAGED_RUNTIME_APPS about which runtimes are install sidecars', () => {
    const managed = Object.keys(MANAGED_RUNTIME_APPS).sort();
    expect(RUNTIME_IDS).toEqual(expect.arrayContaining(managed));
    expect(RUNTIME_IDS.filter(isInstallSidecarRuntime)).toEqual(managed);
  });
});
