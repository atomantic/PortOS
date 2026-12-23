/**
 * Normalize a forge issue state string to `open` / `closed`.
 *
 * GitHub reports `OPEN`/`CLOSED`; GitLab reports `opened`/`closed`/`locked`.
 * Anything unrecognized is treated as open, so an unfamiliar state never reads
 * as "already resolved".
 * @param {string} state
 * @returns {'open'|'closed'}
 */
export function normalizeIssueState(state) {
  const s = (state || '').toLowerCase();
  if (s === 'closed' || s === 'locked') return 'closed';
  return 'open';
}
