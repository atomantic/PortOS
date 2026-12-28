/** Display exact host file-table counters and explicit unavailable/stale readings. */
import { formatCount, formatPercent } from './formatters.js';

export function formatFileDescriptorCount(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return '—';
  const number = Number(value);
  // Linux permits a LONG_MAX limit, which cannot round-trip through Number.
  return Number.isSafeInteger(number) ? formatCount(number) : new Intl.NumberFormat('en-US').format(BigInt(value));
}

export function fileDescriptorRatio(sample) {
  if (sample?.status === 'ok') return formatPercent(sample.usagePercent, { decimals: 1 });
  if (sample?.reason === 'system-file-table-exhausted') return 'System limit reached';
  if (sample?.reason === 'process-file-limit-exhausted') return 'App limit reached';
  if (sample?.status === 'unsupported') return 'Unsupported';
  if (sample?.status === 'stale') return 'Stale';
  return 'Unavailable';
}

export function fileDescriptorCountLabel(sample) {
  return sample?.status === 'ok' ? `${formatFileDescriptorCount(sample.used)} / ${formatFileDescriptorCount(sample.limit)}` : 'No current measurement';
}
