#!/usr/bin/env node
/**
 * Dry-run, or stopped-server, wrapper around the Grok usage repair.
 *
 * While PortOS is running, use Reconcile now on the Usage page. That path
 * writes the server's in-memory ledger, so the next save cannot drop the rows.
 * This script prints the same plan and, with --apply, calls that same repair
 * only when this process is the one that owns the local usage ledger. Stop PortOS
 * first. A running server keeps the ledger in memory and will overwrite a
 * file this process saved.
 *
 *   node scripts/ops/backfill-grok-usage.js
 *   node scripts/ops/backfill-grok-usage.js --home /path/to/home --data /path/to/data
 *   node scripts/ops/backfill-grok-usage.js --apply
 *
 * Cache rates re-price when the Usage page is built. This script does not
 * rewrite those tokens. It also cannot recover past HTTP calls that never
 * stored prompt size, cache, or reasoning; the 200k tier for chars/4
 * estimates; the subscription allowance percent; or Imagine resolution above
 * the default tier.
 */

import { summarizeGrokRepairAdditions } from '../../server/services/grokUsageRepair.js';
import { runUsageRepairCli } from '../lib/usageRepairDatabase.js';

function printPlan(plan) {
  const counts = summarizeGrokRepairAdditions(plan.additions);
  console.log(`Grok usage repair: ${counts.added} addition(s).`);
  for (const item of plan.additions) {
    console.log(`  ${item.day}  ${item.repairId}  model=${item.record.model || '(default)'}  images=${item.record.images || 0}  videoSeconds=${item.record.videoSeconds || 0}  longIn=${item.record.longTokensIn || 0}`);
  }
  console.log(`Summary: ${counts.turns} long-context turn(s), ${counts.images} image row(s), ${counts.videos} video row(s).`);
  for (const note of plan.notes) console.log(`Note: ${note}`);
  console.log('Not recoverable: past HTTP calls that never stored prompt size, cache, or reasoning; chars/4 estimates; the subscription allowance percent; Imagine resolution above the default tier.');
  console.log('Cache rates re-price themselves when you reload the Usage page. This script does not rewrite those tokens.');
}

await runUsageRepairCli({
  label: 'Grok',
  load: async () => {
    const { applyGrokUsageRepair, planGrokUsageRepairFromDisk } = await import('../../server/services/grokUsageBackfill.js');
    return { applyRepair: applyGrokUsageRepair, planRepair: planGrokUsageRepairFromDisk };
  },
  printPlan,
  describeApplied: (result) => `${result.turns} long-context turn(s), ${result.images} image row(s), ${result.videos} video row(s).`,
});
