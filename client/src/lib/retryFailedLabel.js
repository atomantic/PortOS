/**
 * The label of a board's **Retry failed** button with what the click costs, from the server's failed rows (`retryCostUsd`).
 */
import { formatUsd } from './formatters.js';

/** A `retryCostUsd` of 0 is free. Null is a price nobody knows, and so is a row whose price was not read yet. */
export function retryFailedLabel(rows) {
  const known = rows.map((row) => row.retryCostUsd).filter(Number.isFinite);
  const totalUsd = known.reduce((sum, usd) => sum + usd, 0);
  const hasUnknown = known.length < rows.length;
  if (totalUsd > 0) return `Retry failed · about ${formatUsd(totalUsd)}${hasUnknown ? ' + unknown' : ''}`;
  return hasUnknown ? 'Retry failed · price unknown' : 'Retry failed';
}
