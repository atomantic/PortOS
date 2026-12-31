/** Pure projection shared by the managed-app row and the existing review gate. */
export const REPAIR_MAX_AGE_MS = 24 * 60 * 60_000;
export const ACTIVE_REPAIR_STATUSES = new Set(['queued', 'planning', 'publishing', 'review-pending', 'awaiting-review']);
export const repairResolutionEntries = state => Array.isArray(state?.repairResolutions) ? state.repairResolutions : [];
export const repairResolutionFor = (app, number) => repairResolutionEntries(app?.issueWatcherState).find(entry => entry.number === number) || null;
// Required CI can never become skippable because the repair model suggested it.
export const repairResolutionRequiresCi = (app, number, head) => repairResolutionFor(app, number)?.head === head;
export function publicRepairResolution(app, number) {
  const row = repairResolutionFor(app, number);
  if (!row) return null;
  const { id, head, status, attempts, message, updatedAt, disposition, evidence } = row;
  return { id, head, status, attempts, message, updatedAt, ...(disposition ? { disposition, evidence } : {}), active: ACTIVE_REPAIR_STATUSES.has(status) };
}

/** Check names can repeat across workflows. Preserve the highest observed
 * multiplicity rather than allowing one green job to stand in for two. */
export function repairCheckNameCounts(names) {
  const counts = new Map();
  for (const name of names || []) if (typeof name === 'string' && name) counts.set(name, (counts.get(name) || 0) + 1);
  return counts;
}
export function combineRepairCheckNames(before, after) {
  const counts = repairCheckNameCounts(before);
  for (const [name, count] of repairCheckNameCounts(after)) counts.set(name, Math.max(count, counts.get(name) || 0));
  return [...counts].flatMap(([name, count]) => Array(count).fill(name));
}
