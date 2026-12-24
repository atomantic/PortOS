/**
 * Which provider a scheduled step or handler spends when it names a provider family.
 */

import { isProcessProvider } from '../../lib/provider/providerTypes.js';
import { hasLocalRuntimeMarker } from '../../lib/aiToolkit/internal/localRuntimeMarkers.js';
import { getAllProviders } from '../provider/providers.js';
import { resolvePickedProvider } from '../provider/pickedProvider.js';
import { commandBasename } from '../../lib/provider/providerModels.js';
import { withoutService } from '../../lib/provider/providerFamilies.js';

/**
 * Is this the "no subscription family" identity? A MANUAL maintenance run
 * (`services/maintenanceRun.js`) may pin a provider in no family (OpenCode TUI, local
 * wrappers) and constructs this identity explicitly, so a missing family is never
 * mistaken for it.
 */
export const isUnfamilied = (family) => family?.unfamilied === true && !family.id;

/**
 * An agent-capable provider in the family. A job's explicit `providerId` wins;
 * otherwise match the family id against enabled providers, preferring type `prefer`
 * (default `tui`: unattended agent runs should be watchable and steerable; most families
 * register CLI and TUI and the CLI sorts first). A PROGRAMMATIC job passes `prefer: 'cli'`
 * (one headless prompt); the other type stays a fallback so a one-type family still runs.
 *
 * Excluded: API-type providers (billed per token) and local-runtime wrappers (no
 * subscription; `resolveEnabledFamilies` drops them from quota cards too).
 * `unfamilied` lifts the local-runtime exclusion only together with an explicit
 * `providerId`; `isProcessProvider` must still hold because the ladder spawns a CLI/TUI agent.
 */
export function providerForFamily(providers, { familyId, providerId, prefer = 'tui', unfamilied = false }) {
  const localRuntimeAllowed = unfamilied === true && !familyId && Boolean(providerId);
  const available = (providers || []).filter((provider) =>
    provider?.enabled
    && (localRuntimeAllowed || !hasLocalRuntimeMarker(provider))
    && isProcessProvider(provider));
  if (providerId) return available.find((provider) => provider.id === providerId) || null;
  const inFamily = available.filter((provider) => !(provider.executionSourceProviderId || provider.executionSelectionRoot) && matchesFamily(provider, familyId));
  return inFamily.find((provider) => provider.type === prefer) || inFamily[0] || null;
}

/**
 * Does this provider belong to `familyId`? The BINARY identifies the family, not the id
 * (`agy` ships as `antigravity-cli`/`antigravity-tui`); the id substring is the fallback
 * for wrapper scripts. `providerForFamily` honors an explicit `providerId` pin without
 * re-checking it, so `resolveFamilyProvider` does.
 */
const matchesFamily = (provider, familyId) => {
  const needle = String(familyId || '').toLowerCase();
  if (!needle) return false;
  return commandBasename(provider.command) === needle
    || withoutService(provider.id).toLowerCase().includes(needle);
};

/** Reason reported when the family has no usable provider; an unfamilied run was given no provider to pin. */
export const noProviderReason = (family) => (isUnfamilied(family)
  ? 'a run outside every subscription family must name the provider to use'
  : `no enabled CLI/TUI provider in the ${family?.id} family`);

/** `providerForFamily` against the pinned provider, or against the live list when nothing is pinned. */
export async function resolvePinnedProvider({ job, family, prefer }) {
  const providerId = job?.providerId || null;
  const providers = providerId ? [await resolvePickedProvider(providerId)] : (await getAllProviders())?.providers;
  return providerForFamily(providers, {
    familyId: family?.id,
    providerId,
    prefer,
    unfamilied: isUnfamilied(family),
  });
}

/**
 * The provider a step will actually spend, as `{ provider }`, or `{ error }`. Without this
 * a step whose family has no enabled CLI/TUI provider would queue on the daemon's pick and
 * spend another subscription. For an UNFAMILIED run (only `maintenanceRun.js` makes one),
 * `providerForFamily` still requires an ENABLED, process-capable provider.
 */
export async function resolveFamilyProvider({ job, family, prefer }) {
  const provider = await resolvePinnedProvider({ job, family, prefer });
  if (!provider) {
    return {
      error: job?.providerId
        ? `pinned provider "${job.providerId}" is not an enabled CLI/TUI provider`
        : noProviderReason(family),
    };
  }
  if (!isUnfamilied(family) && !matchesFamily(provider, family.id)) {
    return { error: `pinned provider "${provider.id}" does not belong to the ${family.id} family` };
  }
  return { provider };
}
