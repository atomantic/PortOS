/** Native scheduled issue-claim lane. A coordinator can launch a whole swarm;
 * the general agent cap cannot infer that its Xcode builds share this host.
 * The lane reserves coordinators, not simulator instances or child processes.
 * Native build tooling must separately manage actual Xcode test concurrency.
 */
import { normalizeResourceGuard } from '../../lib/cos/resourceGuardConfig.js';
import { isScheduledClaimTask } from '../../lib/cos/scheduledClaimCpuAdmission.js';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { isTruthyMeta } from '../../lib/metadataFlags.js';
import { PR_COMPLETIONS } from '../../lib/prDisposition.js';

const NATIVE_APP_TYPES = new Set(['ios-native', 'macos-native', 'xcode']);
const NATIVE_CLAIM_REGISTRY_HOLD = 'Managed app types unavailable; waiting for the native claim admission check';

export function nativeClaimLimit(config, platform = process.platform) {
  const guard = normalizeResourceGuard(config?.resourceGuard);
  return platform === 'darwin' && guard.enabled ? guard.maxNativeClaimCoordinators : Infinity;
}

/** Release coordinators also run native builds, so they consume the lane while
 * active. Their own dispatch, manual work, and non-claim scheduler tasks are
 * never limited by this lane. */
export function isNativeClaimWork(task) {
  const meta = task?.metadata;
  return hasClaimFlowContract(task)
    // The registered/recovered agent record projects the trusted claim-flow
    // contract into configClaimFlow instead of copying the task's claimFlow.
    || isTruthyMeta(meta?.configClaimFlow)
    || (meta?.analysisType || meta?.taskAnalysisType) === 'do-release';
}

export function isNativeClaimCoordinator(task, nativeAppIds) {
  return nativeAppIds.has(task?.metadata?.taskApp || task?.metadata?.app)
    && isNativeClaimWork(task);
}

/** A claim that ended to wait for GitHub CI and is due to run again
 * (githubCiWait.js). The marker stays until the task settles. */
export const resumesAfterGithubWait = task => Boolean(task?.metadata?.githubCiWait);

/** The claims that start only while the lane is free. A claim that a person
 * started skips the lane once; after a GitHub wait another claim can be
 * building, so its resumed run takes its turn like a scheduled one. */
export const waitsForNativeLane = task => isScheduledClaimTask(task) || resumesAfterGithubWait(task);

/** Ending this run to wait for GitHub frees a slot that other claims need. The
 * last run of the spawn budget has no successor, so it must finish by itself.
 * The wait never ends for a draft PR, and has no time left for a task whose
 * window has passed, so those runs watch CI themselves too. */
export async function canYieldNativeLane(task, config, options) {
  if (!hasClaimFlowContract(task) || task.metadata.prCompletion === PR_COMPLETIONS.DRAFT
    || Date.parse(task.metadata.githubCiWait?.expiresAt) <= Date.now()) return false;
  const { MAX_TOTAL_SPAWNS } = await import('../../lib/cos/cosTaskMetadata.js');
  if ((Number(task.metadata?.totalSpawnCount) || 0) + 1 >= MAX_TOTAL_SPAWNS) return false;
  const lane = await loadNativeClaimLane(config, options);
  return isNativeClaimCoordinator(task, lane.nativeAppIds);
}

/** Missing/deleted app rows cannot be assumed nonnative. This is called only
 * for claims that wait for the lane; other work remains unaffected. */
export function nativeClaimClassificationHoldReason(task, lane) {
  if (!Number.isFinite(lane.limit)) return null;
  if (lane.unavailable) return NATIVE_CLAIM_REGISTRY_HOLD;
  const appId = task?.metadata?.taskApp || task?.metadata?.app;
  return !appId || lane.knownAppIds?.has(appId) ? null
    : 'Managed app is not in the registry; waiting for native claim classification';
}

export function nativeClaimLaneHoldReason(occupancy, limit) {
  return occupancy >= limit
    ? `Native claim coordinators at capacity (${occupancy}/${limit}); waiting for native work to finish before starting another claim`
    : null;
}

/** Read the managed app registry rather than inferring platform from a user
 * prompt, app name, or mutable source file. It already identifies these types
 * for the Xcode tools; no shell, SDK/device, or repo probes at each tick. */
export async function loadNativeClaimLane(config, {
  platform = process.platform,
  getApps = async () => (await import('../apps.js')).getAllApps(),
} = {}) {
  const limit = nativeClaimLimit(config, platform);
  if (!Number.isFinite(limit)) return { limit, nativeAppIds: new Set() };
  try {
    const apps = await getApps();
    return {
      limit,
      knownAppIds: new Set(apps.map(app => app.id)),
      nativeAppIds: new Set(apps.filter(app => NATIVE_APP_TYPES.has(app.type)).map(app => app.id)),
    };
  } catch {
    // A registry outage must neither let an unknown native claim overcommit
    // nor break the scheduler walk (manual and nonclaim work can proceed).
    return { limit, nativeAppIds: new Set(), unavailable: true };
  }
}
