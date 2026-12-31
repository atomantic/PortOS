/**
 * Managed-app tracker facade. Repository proof belongs at the service boundary;
 * the lib's generic tracker resolution remains independent of service modules.
 */
import {
  resolveAppForgeTarget as resolveForge,
  resolveAppWorkTracker as resolveTracker,
  resolveTrackerFilingBlock as resolveFiling,
} from '../lib/workTracker.js';
import { contributionTargetPin } from '../lib/contributionTargetPin.js';

async function resolveContributionIssueTarget(app, { repoPath }) {
  const { resolveAppContributionTarget } = await import('./managedAppRepositories.js');
  const result = await resolveAppContributionTarget(app, { repoPath });
  return {
    tracker: 'github',
    target: {
      ...result.upstream,
      contributionMode: 'upstream',
      contributionTargetAtQueue: contributionTargetPin(result),
    },
  };
}

export function resolveAppForgeTarget(app, options) {
  if (app?.contributionMode === 'upstream' && options?.purpose === 'issue') {
    return resolveForge(app, { ...options, resolveContributionIssueTarget });
  }
  return options === undefined ? resolveForge(app) : resolveForge(app, options);
}

export function resolveAppWorkTracker(app, options) {
  if (app?.contributionMode === 'upstream') {
    return resolveTracker(app, { ...options, resolveContributionIssueTarget });
  }
  return options === undefined ? resolveTracker(app) : resolveTracker(app, options);
}

export function resolveTrackerFilingBlock(app, type, options) {
  if (app?.contributionMode === 'upstream') {
    return resolveFiling(app, type, { ...options, resolveContributionIssueTarget });
  }
  return options === undefined ? resolveFiling(app, type) : resolveFiling(app, type, options);
}
