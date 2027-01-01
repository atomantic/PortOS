/** Read cumulative Codex rollout deltas within the run window and reserve their billing boundaries. */

import { assertCodexInventoryComplete, codexSpeedRepairId, readCodexAccountingSources } from '../../codexUsageSources.js';
import { SPEED_LEDGER_FIELDS, TOKEN_FIELDS } from '../../../lib/usageFields.js';
import { parseCodexRollout } from '../../../lib/provider/transcriptUsage/codex.js';
import { totalTranscriptTokens } from '../../../lib/provider/transcriptUsage/core.js';
import { addBuckets } from '../usageBuckets.js';
import { billedCodexBoundary } from '../usageClaims.js';
import { cwdMatches } from './files.js';

function hasSpeed(bucket) {
  return SPEED_LEDGER_FIELDS.some((field) => (bucket?.[field] || 0) > 0);
}

function subtractBuckets(absolute, billed) {
  return Object.fromEntries(TOKEN_FIELDS.map(field => [field, Math.max(0, (absolute[field] || 0) - (billed?.[field] || 0))]));
}

function maxBuckets(billed, absolute) {
  return Object.fromEntries(TOKEN_FIELDS.map(field => [field, Math.max(billed?.[field] || 0, absolute[field] || 0)]));
}

export async function readCodexSessions({ home, workspacePath, from, to, fold, reserveCodex }) {
  const inventory = await readCodexAccountingSources({ home, modifiedSince: from });
  // Unknown/conflicting copies can overlap otherwise valid sessions.
  assertCodexInventoryComplete(inventory);
  // Parse everything, then claim in one synchronous step: an overlapping run never
  // sees a claim from a read that a later load fails. Records are dropped per session.
  const overlapping = [];
  for (const session of inventory.sessions) {
    if (!cwdMatches(session.cwd, workspacePath)) continue;
    const records = await session.loadRecords();
    // Require the run's own window to overlap this rollout at all, so a
    // rollout from an unrelated period isn't attributed to this run.
    if (totalTranscriptTokens(parseCodexRollout(records, { from, to })) === 0) continue;
    overlapping.push({ session, records });
  }
  for (const { session, records } of overlapping) {
    // Bill the delta from the last absolute count, bounded by this run's end.
    // A windowed baseline double-subtracts prior usage; an uncapped end bills
    // growth from later runs. Timestamps alone cannot identify equal-ms snapshots.
    const billed = billedCodexBoundary(session);
    // Speed on this absolute read is only the growth past `billed`. Base
    // tokens stay cumulative so subtractBuckets still nets them. A missing
    // billed field does not constrain the frontier.
    const absolute = parseCodexRollout(records, { to, billedBaseline: billed || null });
    const net = { ...absolute, ...subtractBuckets(absolute, billed) };
    if (totalTranscriptTokens(net) === 0) continue;
    // A first bill includes the whole cumulative speed, so the historical
    // repair must not add it again. A legacy boundary that only bills the
    // growth does not take that id — the repair still owes the covered part.
    if (billed == null && hasSpeed(net)) net.codexSpeedRepairIds = [codexSpeedRepairId(session.id)];

    // Advance synchronously. A truncated rollout cannot rewind its baseline.
    // Speed fields hold previous plus newly billed usage, omitting zeroes.
    const boundary = maxBuckets(billed, absolute);
    for (const field of SPEED_LEDGER_FIELDS) {
      const accounted = (billed?.[field] || 0) + (net[field] || 0);
      if (accounted) boundary[field] = accounted;
    }
    reserveCodex(session, boundary);
    // Mirror the net into `byModel` — callers bill from the per-model records,
    // so leaving them at absolute totals would re-charge the billed portion.
    // Bills the whole net to the rollout's first model, as the transcript reader
    // does; nativeUsageHistory splits by call.
    const modelKey = Object.keys(absolute.byModel || {})[0];
    fold(modelKey
      ? { ...net, byModel: { [modelKey]: addBuckets({}, net) } }
      : net);
  }
}
