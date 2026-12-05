/**
 * Move untouched CoS approval-gate defaults to "approve only public action as
 * the user" (#21706). Rewrites `data/cos/config.json`, which stores the whole
 * merged config, so an install that never changed a gate still carries the old
 * defaults on disk and would keep them forever.
 *
 * Values are frozen here, not imported: the live defaults may move again.
 *
 * - `safetyKindApproval.alwaysApproveKinds` equal to the old default (the four
 *   old kinds, any order) becomes the new default.
 * - A curated list that still holds `publish` gains `outbound-message`: the old
 *   `publish` kind covered outbound sends, and that part is now its own kind.
 *   Nothing is removed from a curated list.
 * - `confidenceAutoApproval` equal to the old default object gets
 *   `enabled: false`. Customized thresholds or a deliberate toggle are kept.
 * - A `confidenceAutoApproval` object with no boolean `enabled` (a hand edit)
 *   meant "on" under the old reader and reads "off" under the new one, so it is
 *   pinned to `enabled: true` to keep that install's behavior.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const CONFIG_PATH = 'cos/config.json';
export const OWNED_OUTPUT_PATHS = [CONFIG_PATH];

const OLD_ALWAYS_APPROVE_KINDS = ['content', 'publish', 'federation', 'external-pr'];
const NEW_ALWAYS_APPROVE_KINDS = ['content', 'outbound-message', 'publish'];
const OLD_CONFIDENCE = { enabled: true, highThreshold: 80, lowThreshold: 50, minSamples: 5 };

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isOldKindList = (list) => list.length === OLD_ALWAYS_APPROVE_KINDS.length
  && OLD_ALWAYS_APPROVE_KINDS.every((kind) => list.includes(kind));

const isOldConfidence = (value) => Object.keys(value).length === Object.keys(OLD_CONFIDENCE).length
  && Object.entries(OLD_CONFIDENCE).every(([key, expected]) => value[key] === expected);

/** Pure: the changes for one stored config, as `{ next, changes }`; `changes` is empty when nothing applies. */
export function migrateApprovalGates(config) {
  const next = { ...config };
  const changes = [];

  const safety = config.safetyKindApproval;
  const kinds = isPlainObject(safety) && Array.isArray(safety.alwaysApproveKinds) ? safety.alwaysApproveKinds : null;
  if (kinds && isOldKindList(kinds)) {
    next.safetyKindApproval = { ...safety, alwaysApproveKinds: [...NEW_ALWAYS_APPROVE_KINDS] };
    changes.push(`held kinds ${kinds.join(', ')} → ${NEW_ALWAYS_APPROVE_KINDS.join(', ')}`);
  } else if (kinds && kinds.includes('publish') && !kinds.includes('outbound-message')) {
    next.safetyKindApproval = { ...safety, alwaysApproveKinds: [...kinds, 'outbound-message'] };
    changes.push('added outbound-message to a curated held-kind list that holds publish');
  }

  const confidence = config.confidenceAutoApproval;
  if (isPlainObject(confidence) && isOldConfidence(confidence)) {
    next.confidenceAutoApproval = { ...confidence, enabled: false };
    changes.push('confidence gate default on → off');
  } else if (isPlainObject(confidence) && Object.keys(confidence).length > 0 && typeof confidence.enabled !== 'boolean') {
    next.confidenceAutoApproval = { ...confidence, enabled: true };
    changes.push('pinned a customized confidence gate on');
  }

  return { next, changes };
}

export default {
  async up({ rootDir }) {
    const configPath = join(rootDir, 'data', CONFIG_PATH);
    const config = await readJsonOrNull(configPath);
    if (!isPlainObject(config)) return { updated: 0, reason: 'no-config' };

    const { next, changes } = migrateApprovalGates(config);
    if (changes.length === 0) return { updated: 0, reason: 'already-applied' };

    await writeJsonAtomic(configPath, next);
    for (const change of changes) console.log(`🔓 migration 484: CoS approval gates — ${change}`);
    return { updated: changes.length };
  },
};
