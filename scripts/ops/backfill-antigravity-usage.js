#!/usr/bin/env node
/**
 * Dry-run, or stopped-server, wrapper around the Antigravity usage repair.
 *
 * While PortOS is running, use Reconcile now on the Usage page so the
 * server applies the repair itself. This script prints the repair plan by
 * default. Stop PortOS before using --apply, which writes to the active
 * install's PostgreSQL usage ledger.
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
