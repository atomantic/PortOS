/**
 * Read-only leftover-branch idle detector for the operator-action ledger
 * (#5596, epic #5593).
 *
 * Surfaces local branches with no live owner while no CoS agents are running,
 * plus the last time the operator pressed Run Now on `branch-reconcile`.
 * NEVER invokes the branch reconciler or an on-demand schedule trigger — a finding is an insight,
 * not an automatic Run Now.
 *
 * `gatherBranchState` already talks to git; this module does not scrape git
 * itself and is not on the recorder hot path.
 */

import { isDeepStrictEqual } from 'node:util';
import { PATHS } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { getActiveAgentIds } from './agent/agentState.js';
import { getActiveApps } from './apps.js';
import { gatherBranchState, classifyBranches } from './branchReconcile.js';
import { cosEvents } from './cos/cosEvents.js';
import { dashboardEvents } from './dashboardEvents.js';
import { getDefaultBranch } from './git/status.js';
import { quietStartScopes } from './taskScheduleConstants.js';
import { loadSchedule } from './taskScheduleStore.js';
import { listUserActions } from './userActions.js';

export const LEFTOVER_BRANCH_LOOKBACK_DAYS = 14;
export const LEFTOVER_BRANCH_CACHE_TTL_MS = 10 * 60_000;
/**
 * Branch names carried per app so the banner can name a few without unbounded
 * payload growth. They reach the local UI only — `formatLeftoverBranchSnippet`
 * below stays counts-only on purpose, so a branch name (which can carry a
 * private project or issue title) never rides into an agent prompt and out into
 * a filed issue.
 */
export const LEFTOVER_BRANCH_SAMPLE_LIMIT = 6;

let leftoverCache = { at: null, findings: [] };
let inFlight = null;

export function __resetLeftoverBranchCache() {
  leftoverCache = { at: null, findings: [] };
}

function markLeftoverBranchesStale() {
  leftoverCache = { ...leftoverCache, at: null };
}

dashboardEvents.on('leftover-branches:stale', markLeftoverBranchesStale);
// A changed start choice can add or remove apps.
cosEvents.on('schedule:changed', markLeftoverBranchesStale);

const lastManualReconcile = (events, appId) => {
  const match = (events || []).find((event) => (
    event?.type === 'cos.schedule.trigger'
    && event.actor === 'user'
    && event.target === 'branch-reconcile'
    && (event.payload?.appId ?? event.targetName ?? null) === appId
  ));
  return match?.happenedAt ?? null;
};

/** `{ NEEDS_PR: 2, MERGED: 1 }` — what KIND of leftovers an app is holding. */
const countByState = (rows) => rows.reduce((counts, row) => {
  const state = row.state || 'UNKNOWN';
  counts[state] = (counts[state] || 0) + 1;
  return counts;
}, {});

async function computeIdleLeftoverBranches({
  now = Date.now(),
  getActiveApps: getApps = getActiveApps,
  gatherBranchState: gather = gatherBranchState,
  classifyBranches: classify = classifyBranches,
  getDefaultBranch: getDefault = getDefaultBranch,
  listUserActions: listActions = listUserActions,
  loadSchedule: readSchedule = loadSchedule,
  portosRoot = PATHS.root,
} = {}) {
  const apps = [...(await getApps())];
  if (!apps.some((app) => app.id === PORTOS_APP_ID)) {
    apps.unshift({ id: PORTOS_APP_ID, name: 'PortOS', repoPath: portosRoot });
  }

  // Those apps reconcile by themselves, so they need no card.
  const { tasks } = await readSchedule();
  const automatic = new Set(quietStartScopes('branch-reconcile', tasks['branch-reconcile'], apps));

  const from = new Date(now - LEFTOVER_BRANCH_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const triggers = await listActions({
    type: 'cos.schedule.trigger',
    actor: 'user',
    from,
    limit: 100,
  });

  let failure;
  const findings = await mapWithConcurrency(apps, 4, async (app) => {
    if (!app.repoPath || automatic.has(app.id)) return null;
    try {
      const defaultBranch = await getDefault(app.repoPath);
      const inputs = await gather(app.repoPath, { defaultBranch, activeAgentIds: [] });
      const leftovers = classify(inputs).filter((row) => !row.liveOwnerReason);
      if (leftovers.length === 0) return null;
      return {
        appId: app.id,
        // The card names the app so the operator can reconcile it directly.
        appName: app.name || app.id,
        leftoverCount: leftovers.length,
        states: countByState(leftovers),
        branches: leftovers.slice(0, LEFTOVER_BRANCH_SAMPLE_LIMIT).map((row) => row.branch).filter(Boolean),
        lastUserReconcileAt: lastManualReconcile(triggers, app.id),
        agentsIdle: true,
      };
    } catch (error) {
      // Drain all workers before releasing the shared refresh, even on failure.
      failure ??= { error };
      return null;
    }
  });
  if (failure) throw failure.error;
  // Worst offender first: the card names one app up front and lists the rest.
  return findings.filter(Boolean).sort((a, b) => b.leftoverCount - a.leftoverCount);
}

function refreshIfStale() {
  if (inFlight) return inFlight;
  const previous = leftoverCache;
  if (previous.at !== null && Date.now() - previous.at < LEFTOVER_BRANCH_CACHE_TTL_MS) return null;

  inFlight = computeIdleLeftoverBranches().then((findings) => {
    if (getActiveAgentIds().length > 0) return [];
    // A completion during the sweep requires another observation on the next read.
    const at = leftoverCache === previous ? Date.now() : null;
    const changed = !isDeepStrictEqual(leftoverCache.findings, findings);
    leftoverCache = { at, findings };
    if (changed) dashboardEvents.emit('cos:insights:changed');
    return findings;
  }).catch((error) => {
    console.error(`❌ Leftover-branch refresh failed: ${error?.message ?? error}`);
    return leftoverCache.findings;
  }).finally(() => { inFlight = null; });

  return inFlight;
}

/** Return the last findings immediately and revalidate stale data in the background. */
export function peekIdleLeftoverBranches() {
  if (getActiveAgentIds().length > 0) return [];
  void refreshIfStale();
  return leftoverCache.findings;
}

/** Wait for stale findings to refresh. Passing injectable test dependencies bypasses the shared cache. */
export async function detectIdleLeftoverBranches(deps = null) {
  const getIds = deps?.getActiveAgentIds ?? getActiveAgentIds;
  if (getIds()?.length > 0) return [];
  const findings = deps ? await computeIdleLeftoverBranches(deps)
    : await (refreshIfStale() ?? leftoverCache.findings);
  return getIds()?.length > 0 ? [] : findings;
}

export function formatLeftoverBranchSnippet(findings) {
  if (!Array.isArray(findings) || findings.length === 0) return '';
  return findings.map((finding) => (
    `leftover-branches: app ${finding.appId} has ${finding.leftoverCount} local branches, agents idle, last manual reconcile ${finding.lastUserReconcileAt || 'never'}`
  )).join('\n');
}

export function formatUserActionDetectorBlock(findings) {
  const snippet = formatLeftoverBranchSnippet(findings);
  if (!snippet) return '';
  return [
    'Leftover-branch findings are READ-ONLY. They never run reconcile and never trigger a scheduled task. Propose a cadence or a Run Now — never enact.',
    '',
    snippet,
  ].join('\n');
}
