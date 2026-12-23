/**
 * `resolvePickedProvider(id, accept)` returns the exact provider a person picked, or null; it never substitutes another.
 *
 * Every provider picker can hand over a saved preset, a Speed choice or a
 * custom combination (`claude.cli@anthropic`). A combination is never in the
 * saved list, so a path that scans `getAllProviders()` for the pick misses it.
 * `null` means missing, switched off or unable to do this work (`accept`), and
 * the caller reports it. The active provider answers only for "nothing picked".
 */

import { getProviderById } from './providers.js';

export async function resolvePickedProvider(id, accept = () => true) {
  const provider = await getProviderById(id);
  return provider && provider.enabled !== false && accept(provider) ? provider : null;
}
