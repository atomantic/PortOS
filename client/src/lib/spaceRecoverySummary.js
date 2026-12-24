/** Report the outcome of a space recovery run as toasts, naming anything that was left in place. */

import toast from '../components/ui/Toast';
import { formatBytes } from './formatters';

export function reportRecovery({ results, freeBytesBefore, freeBytesAfter }) {
  const cleared = results.filter((result) => result.status === 'cleared');
  const left = results.filter((result) => result.status !== 'cleared');
  if (cleared.length) {
    const measured = Number.isFinite(freeBytesBefore) && Number.isFinite(freeBytesAfter);
    const gained = measured ? freeBytesAfter - freeBytesBefore : 0;
    // macOS can release deleted space minutes later, so a small gain is not reported as the result.
    toast.success(gained > 0
      ? `Cleared ${cleared.length} item(s). ${formatBytes(freeBytesAfter)} is free now.`
      : `Cleared ${cleared.length} item(s). Free space can take a few minutes to update.`);
  }
  if (left.length) toast.error(left.map((result) => `${result.label}: ${result.reason}`).join(' '));
}
