#!/usr/bin/env node
/**
 * Dry-run, or stopped-server, wrapper around the Antigravity usage repair.
 *
 * While PortOS is running, use Reconcile now on the Usage page. That path
 * writes the server's in-memory ledger, so the next save cannot drop the rows.
 * This script prints the same plan and, with --apply, calls that same repair
 * only when this process is the one that owns the local usage ledger. Stop PortOS
 * first. A running server keeps the ledger in memory and will overwrite a
 * file this process saved.
 *
 *   node scripts/ops/backfill-antigravity-usage.js
 *   node scripts/ops/backfill-antigravity-usage.js --home /path/to/home --data /path/to/data
 *   node scripts/ops/backfill-antigravity-usage.js --apply
 */

import { summarizeAgyRepairAdditions } from '../../server/services/agyUsageRepair.js';
import { runUsageRepairCli } from '../lib/usageRepairDatabase.js';

function printPlan(plan) {
  const counts = summarizeAgyRepairAdditions(plan.additions);
  console.log(`Antigravity usage repair: ${counts.added} addition(s).`);
  for (const item of plan.additions) {
    console.log(`  ${item.day}  ${item.repairId}  model=${item.record.model || '(default)'}  images=${item.record.images || 0}`);
  }
  console.log(`Summary: ${counts.images} image row(s).`);
  for (const note of plan.notes) console.log(`Note: ${note}`);
}

await runUsageRepairCli({
  label: 'Antigravity',
  load: async () => {
    const { applyAgyUsageRepair, planAgyUsageRepairFromDisk } = await import('../../server/services/agyUsageBackfill.js');
    return { applyRepair: applyAgyUsageRepair, planRepair: planAgyUsageRepairFromDisk };
  },
  printPlan,
  describeApplied: (result) => `${result.images} image row(s).`,
});
