// One app's own layer of a scheduled task's agent options: what a click stores.
// The Automation tab and the Schedule page's per-app rows both use it.
import { FILE_ISSUES_MANAGED_FIELDS, fileIssuesEffective } from './tabs/schedule/scheduleConstants';

/**
 * Turn "File issues only" on or off for one app. Turning it off also removes the
 * no-code values that turning it on stored, so worktree, PR and /simplify follow
 * the schedule again. Returns null when nothing is overridden.
 */
export function toggleAppFileIssues(config, overrideMetadata) {
  const next = { ...overrideMetadata };
  for (const field of ['fileIssues', ...FILE_ISSUES_MANAGED_FIELDS]) delete next[field];
  const inherited = fileIssuesEffective(config);
  if (fileIssuesEffective(config, overrideMetadata)) {
    if (inherited) next.fileIssues = false;
  } else if (!inherited) {
    Object.assign(next, { fileIssues: true, useWorktree: false, openPR: false, simplify: false });
  }
  return Object.keys(next).length ? next : null;
}
