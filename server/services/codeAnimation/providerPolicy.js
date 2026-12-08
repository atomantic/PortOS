/**
 * Loads the install's creative provider policy and refuses a dispatch the run is not allowed to make.
 */

import { assertCreativeProviderAllowed, resolveCreativeProviderPolicy } from '../../lib/codeAnimation/providerPolicy.js';

/** Per-run override, else `settings.creativeProviders.policy`, else local-free. */
export async function resolveCodeAnimationProviderPolicy(override) {
  if (override) return resolveCreativeProviderPolicy({ override });
  const { getSettings } = await import('../settings.js');
  let stored;
  try {
    const settings = await getSettings();
    stored = settings?.creativeProviders?.policy;
  } catch (error) {
    console.log(`🎛️ creative provider policy unreadable, using local-free: ${error.message}`);
    stored = undefined;
  }
  return resolveCreativeProviderPolicy({ stored });
}

/** Resolve the policy and refuse a paid provider when the run is local-free. Returns the policy. */
export async function enforceCodeAnimationProvider(subject, override) {
  const policy = await resolveCodeAnimationProviderPolicy(override);
  assertCreativeProviderAllowed(subject, policy);
  return policy;
}
