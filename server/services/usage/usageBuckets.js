/** Sum token buckets while preserving optional long-context and speed fields. */

import { LONG_USAGE_FIELDS, SPEED_LEDGER_FIELDS, TOKEN_FIELDS } from '../../lib/usageFields.js';

export function addBuckets(target, source) {
  for (const field of TOKEN_FIELDS) target[field] = (target[field] || 0) + (source[field] || 0);
  // Copied only when the source has some, so a Codex high-water object that
  // spreads addBuckets does not grow long-context or speed keys it never had.
  for (const field of [...LONG_USAGE_FIELDS, ...SPEED_LEDGER_FIELDS]) {
    if (source?.[field]) target[field] = (target[field] || 0) + source[field];
  }
  return target;
}

function subsetFrom(bucket, fields) {
  const extra = {};
  for (const field of fields) {
    if (bucket?.[field]) extra[field] = bucket[field];
  }
  return extra;
}

export function longUsageFrom(bucket) {
  return subsetFrom(bucket, LONG_USAGE_FIELDS);
}

export function speedUsageFrom(bucket) {
  return subsetFrom(bucket, SPEED_LEDGER_FIELDS);
}
