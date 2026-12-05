/** A local-only preview. Unregistering an app never acts on these Git paths. */
import { isRepo } from './git/status.js';
import { listWorktrees, readCheckoutPresence } from './worktree/status.js';
import { pathsEqual } from './worktree/paths.js';
import { getBranchReconcileOutcome } from './branchReconcileOutcome.js';
import { reconcileInventoryRows } from './branchReconcileInventoryPrune.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';

const empty = { remainingCount: 0, inventoryUnavailable: false };

export async function getAppRemovalPreview(app) {
  if (!app.repoPath) return empty;
  const present = await readCheckoutPresence(app.repoPath);
  const git = present === true ? await isRepo(app.repoPath, { unknownOnError: true }) : present ?? undefined;

  // A never-reconciled app may still have checkouts. Git inventory catches
  // those; a prior scan can also know about work that remains after the
  // registered repository path goes away.
  const [worktrees, outcome] = await Promise.all([
    git === true ? listWorktrees(app.repoPath).catch(() => null) : [],
    getBranchReconcileOutcome(app.id).catch(() => undefined),
  ]);
  const linked = (worktrees || []).slice(1).filter(row => !pathsEqual(row.path, app.repoPath));
  const checkoutPresence = await mapWithConcurrency(linked, 8, row => readCheckoutPresence(row.path));
  const current = linked.filter((_row, index) => checkoutPresence[index] !== false);
  const recorded = (outcome?.remaining ?? []).filter(row => row && row.reason !== 'remote-branch-held'
    && (row.path || row.branch) && (!row.path || !pathsEqual(row.path, app.repoPath)));
  // The first Git worktree entry is the primary checkout, not left-over work.
  // Likewise, a scan row already covered by a linked checkout counts once.
  const remaining = git === true
    ? await reconcileInventoryRows(app.repoPath, recorded)
    : recorded.filter(row => Boolean(row.path));
  const stillPresent = git === true ? remaining : (await mapWithConcurrency(remaining, 8,
    async row => await readCheckoutPresence(row.path) === false ? null : row)).filter(Boolean);
  const other = stillPresent.filter(row => !current.some(tree => row.path
    ? pathsEqual(tree.path, row.path) : tree.branch === `refs/heads/${row.branch}`));
  return {
    remainingCount: current.length + other.length,
    inventoryUnavailable: git === undefined || !worktrees || outcome === undefined || checkoutPresence.includes(null),
  };
}
