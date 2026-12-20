/** Shared claim-ownership lock and trusted reader, independent of reconciliation. */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

// One in-process tail shared by binding and every checkout retirement. A removal
// re-reads owners, re-verifies the checkout and removes it inside one section, so
// a bind lands before that re-read or after the removal, never between them.
// Every bind/release/reserve queues here on a short budget, so resolve a fetch
// or other slow read before entering a section (#12764).
export const withClaimOwnershipLock = createFileWriteQueue();

/** Destructive callers must not consume loadState's empty recovery default. */
export async function readClaimOwnershipAgents() {
  const { readAgentsStateForSafetyCheck } = await import('./cosState.js');
  const snapshot = await readAgentsStateForSafetyCheck().catch(() => null);
  if (snapshot?.trusted !== true || !snapshot.agents || typeof snapshot.agents !== 'object' || Array.isArray(snapshot.agents)) return null;
  const entries = Object.entries(snapshot.agents);
  if (entries.some(([id, agent]) => {
    if (!agent || agent.id !== id || !['running', 'paused', 'completed'].includes(agent.status)) return true;
    if (agent.metadata != null && (typeof agent.metadata !== 'object' || Array.isArray(agent.metadata))) return true;
    return ['claimBranches', 'claimReleasedBranches'].some(key => {
      const bindings = agent.metadata?.[key] ?? agent[key];
      return bindings != null && (!Array.isArray(bindings) || bindings.some(branch => typeof branch !== 'string'));
    });
  })) return null;
  return entries.map(([, agent]) => agent);
}
