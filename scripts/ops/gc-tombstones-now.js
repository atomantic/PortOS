/**
 * One-shot tombstone garbage collection.
 *
 * Drives `sweepTombstones({ graceMs: 0 })` from a CLI so a headless cleanup
 * (post-mass-delete, scripted reset, server-stopped maintenance window) can
 * shrink `data/universe-builder.json` + `data/pipeline-series.json` +
 * `data/pipeline-issues.json` immediately rather than waiting up to 24h for
 * the orchestrator's next scheduled sweep.
 *
 * The existing per-kind safety still fires: a snapshot-mode peer that's
 * enabled for `universe` / `pipeline` without a per-record subscription will
 * cause that kind's cutoff to come back null and the prune to be skipped
 * (the resurrection-safety check is independent of graceMs).
 *
 * IMPORTANT — STOP THE SERVER BEFORE RUNNING. This script invokes the
 * service-layer prune helpers in a SEPARATE Node process from any running
 * portos-server. The service-layer write tails (per-file `writeState`
 * queues) are in-process — they do NOT serialize across processes, so a
 * concurrent `portos-server` write can clobber this script's prune
 * (last-writer-wins on the JSON file). Always:
 *
 *   node scripts/pm2-cli.js stop portos-server                # 1. stop the server
 *   node scripts/ops/gc-tombstones-now.js     #    dry-run first (no --apply)
 *   node scripts/ops/gc-tombstones-now.js --apply
 *   node scripts/pm2-cli.js start portos-server               # 2. restart
 *
 * Seed for this script: the 2026-05-23 inline-Node prune we ran for the
 * post-Echoes-cleanup batch (82 universe + 192 series tombstones acked by
 * peer null from a same-day mass-delete that the user wanted off disk early).
 */
import { sweepTombstones, getSweepStatus } from '../../server/services/sharing/tombstoneGc.js';
import { formatPrunedByKind, kindPluralList, pausedHoldSentence } from '../../server/lib/tombstoneKindLabels.js';

function parseArgs(argv) {
  const out = { apply: false };
  for (const arg of argv.slice(2)) {
    if (arg === '--apply') out.apply = true;
  }
  return out;
}

async function main() {
  const { apply } = parseArgs(process.argv);
  if (!apply) {
    console.log('🧪 DRY-RUN — pass --apply to run deleted-record cleanup\n');
  } else {
    console.log('⚠️  --apply: STOP the server before continuing or prunes may be clobbered');
    console.log('⚠️  Run `node scripts/pm2-cli.js stop portos-server` first, then `node scripts/pm2-cli.js start portos-server` after\n');
  }

  // Dry-run path: report the refusal status only. The prune counts depend
  // on iterating tombstone records (which means reading the same JSON files
  // the actual prune would write to) so we deliberately don't preview them
  // — too easy to misread "would prune N" as "did prune N".
  const status = await getSweepStatus();
  const heldSentence = pausedHoldSentence(status.heldByPausedPeers);
  if (heldSentence) console.log(`⚠️  ${heldSentence}`);
  if (status.refused.length > 0) {
    console.log(`⚠️  Still waiting on ${kindPluralList(status.refused)}: open Instances, select the peer, and turn on that category under Sync Categories so it receives the deletion, or remove the peer. Pausing does not release the hold.`);
    console.log('   Cleanup stays off so a peer that has not received the deletion cannot bring the record back.');
  } else if (!heldSentence) {
    console.log('✅ No refusals — deleted-record cleanup can run for every kind');
  }

  if (!apply) {
    console.log('\n🧪 DRY-RUN complete — re-run with --apply to prune');
    return;
  }

  const result = await sweepTombstones({ graceMs: 0 });
  console.log(`\n🗑️  Pruned ${formatPrunedByKind(result.prunedByKind) || 'nothing'}`);
  if (result.refused.length > 0) {
    console.log(`⚠️  Skipped ${kindPluralList(result.refused)}: open Instances, select the peer, and turn on that category under Sync Categories so it receives the deletion, or remove the peer. Pausing does not release the hold.`);
  }
}

main().catch((err) => {
  console.error(`❌ gc-tombstones-now failed: ${err.message}`);
  process.exit(1);
});
