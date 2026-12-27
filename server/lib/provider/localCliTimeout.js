/** Local headless CLI provider defaults are no-progress bounds; explicit caller deadlines retain their wall-clock semantics. */
import { localRuntimeKind } from '../modelPinMembership.js';

export const usesLocalCliProgressTimeout = (provider) => provider?.type === 'cli' && Boolean(localRuntimeKind(provider));

export function resolveProviderRunTimeout(provider, callerTimeout, defaultTimeout, callerStallTimeout = 0) {
  const inherited = provider?.timeout ?? defaultTimeout;
  if (callerTimeout == null && usesLocalCliProgressTimeout(provider)) {
    return { timeout: 0, stallTimeoutMs: callerStallTimeout > 0 ? callerStallTimeout : inherited };
  }
  const timeout = callerTimeout ?? inherited;
  return { timeout, stallTimeoutMs: timeout > 0 ? 0 : callerStallTimeout };
}
