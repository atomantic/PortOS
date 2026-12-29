/** Inventory reflects current local paths/refs; unreadable and remote-only rows stay. */
import { readCheckoutPathPresence, readInventoryBranchHead, readLocalBranchHeads } from './repoCleanupObservation.js';

export const sameRetirementCheckout = (left, right) => (left.branch ?? null) === (right.branch ?? null)
  && left.path === right.path && left.head === right.head;

export async function reconcileInventoryRows(repoPath, rows) {
  const current = [];
  const pathPresences = await Promise.all(rows.map(row => row?.path && row.reason !== 'remote-branch-held'
    ? readCheckoutPathPresence(row.path).catch(() => null) : false));
  let snapshot;
  const appendLocalBranch = row => {
    const index = current.findIndex(entry => !entry.path && entry.reason !== 'remote-branch-held' && entry.branch === row.branch);
    if (index < 0) current.push(row);
    else if (current[index].reason === 'branch-cleanup-pending') current[index] = row;
  };
  for (const [index, row] of rows.entries()) {
    if (row?.reason === 'remote-branch-held' || (!row?.path && !row?.branch)) { current.push(row); continue; }
    const pathPresent = pathPresences[index];
    if (pathPresent !== false) { current.push(row); continue; }
    if (!row.branch) continue;
    if (snapshot === undefined) snapshot = await readLocalBranchHeads(repoPath);
    const head = await readInventoryBranchHead(repoPath, row.branch, snapshot);
    if (head === null) { current.push(row); continue; }
    if (head === false) continue;
    if (!row.path) { appendLocalBranch({ ...row, head }); continue; }
    // Checkout identities/locks belong to the vanished path, never to its ref.
    const branch = { branch: row.branch, head, locked: false, lockReason: null, reason: 'branch-cleanup-pending' };
    appendLocalBranch(branch);
  }
  return current;
}
