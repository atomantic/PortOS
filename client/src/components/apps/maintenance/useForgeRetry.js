/** Display the server-provided GitHub retry deadline without polling. */

import { useTimeTick } from '../../../hooks/useTimeTick.js';
import { formatDurationMs } from '../../../lib/formatters.js';

export function useForgeRetry(data) {
  const limited = data?.reason === 'gh-rate-limited';
  const deadline = limited ? Date.parse(data.retryAt) : NaN;
  const tick = useTimeTick(1000, { enabled: deadline > Date.now() });
  const remaining = deadline - Math.max(tick, Date.now());
  if (!limited) return { waiting: false, message: null };
  const waiting = remaining > 0;
  const next = waiting ? `Retry in ${formatDurationMs(Math.ceil(remaining / 1000) * 1000)}`
    : Number.isFinite(deadline) ? 'You can retry now' : data.remedy;
  return { waiting, message: [data.headline || 'GitHub rate limit reached', next].filter(Boolean).join(' · ') };
}
