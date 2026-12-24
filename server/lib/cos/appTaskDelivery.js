/**
 * `resolveAppTaskDelivery(metadata, app)` decides whether a scheduled task of an app works in a worktree and opens a pull request.
 *
 * The task generator applies it before dispatch and the per-app switches show it,
 * so what a switch says is what the run does. A task, schedule or per-app choice
 * wins over the app's own defaults. A pull request implies a worktree, so the PR is
 * settled first: `defaultUseWorktree: false` does not block `defaultOpenPR: true`.
 * A key that nobody decides stays absent.
 */

import { isFalsyMeta, isTruthyMeta } from '../metadataFlags.js';

export function resolveAppTaskDelivery(metadata, app) {
  let { useWorktree, openPR } = metadata;
  if (openPR === undefined) {
    if (isFalsyMeta(useWorktree) || app.defaultOpenPR === false) openPR = false;
    else if (app.defaultOpenPR === true || app.defaultUseWorktree === true || isTruthyMeta(useWorktree)) openPR = true;
  }
  if (isTruthyMeta(openPR)) useWorktree = true;
  else if (useWorktree === undefined && typeof app.defaultUseWorktree === 'boolean') useWorktree = app.defaultUseWorktree;
  if (isFalsyMeta(useWorktree)) openPR = false;
  return {
    ...(useWorktree !== undefined && { useWorktree }),
    ...(openPR !== undefined && { openPR }),
  };
}
