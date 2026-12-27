// Local inference throughput varies enormously by model, quant, context and
// contention. Treat the provider's ordinary deadline as a no-progress bound
// rather than killing a healthy local headless request partway through output.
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
