/** Native scheduled issue-claim lane. A coordinator can launch a whole swarm;
 * the general agent cap cannot infer that its Xcode builds share this host.
 * The lane reserves coordinators, not simulator instances or child processes.
 * Native build tooling must separately manage actual Xcode test concurrency.
 */
import { normalizeResourceGuard } from '../../lib/cos/resourceGuardConfig.js';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { isTruthyMeta } from '../../lib/metadataFlags.js';

const NATIVE_APP_TYPES = new Set(['ios-native', 'macos-native', 'xcode']);
export const NATIVE_CLAIM_REGISTRY_HOLD = 'Managed app types unavailable; waiting for the native claim admission check';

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

/** Missing/deleted app rows cannot be assumed nonnative. This is called only
 * for clocked claim admission; other work remains unaffected. */
export function nativeClaimClassificationHoldReason(task, lane) {
  if (!Number.isFinite(lane.limit)) return null;
  if (lane.unavailable) return NATIVE_CLAIM_REGISTRY_HOLD;
  const appId = task?.metadata?.taskApp || task?.metadata?.app;
  return lane.knownAppIds?.has(appId) ? null
    : 'Managed app is not in the registry; waiting for native claim classification';
}

export function nativeClaimLaneHoldReason(occupancy, limit) {
  return occupancy >= limit
    ? `Native claim coordinators at capacity (${occupancy}/${limit}); waiting for native work to finish before starting another scheduled claim`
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
