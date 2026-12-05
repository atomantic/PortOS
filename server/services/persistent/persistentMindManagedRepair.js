/** Strictly local, separately granted software repair for an operator Mind. */
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { getDomainMode } from '../../lib/domainAutonomy.js';
import { ServerError } from '../../lib/errorHandler.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { settleAdmissionEventually } from '../../lib/maintenanceSettlementRetry.js';
import { normalizePersistentMindCapabilities } from '../../lib/persistent/persistentMindCapabilities.js';
import { normalizePersistentMindMaintainer } from '../../lib/persistent/persistentMindMaintainer.js';
import { normalizePersistentMindProfile } from '../../lib/persistent/persistentMindProfile.js';
import { loadState } from '../cos/cosState.js';
import { repairPinnedMkserveEngineCache } from '../mkserveRuntimeManager.js';

const KIND = 'mind-managed-runtime-repair';
const RESOURCE = 'mkserve';
const deny = () => new ServerError('mkserve repair requires an active PortOS maintainer wake, CoS Execute mode, PortOS reads, and the mkserve repair grant.', {
  status: 403, code: 'MIND_MANAGED_REPAIR_DENIED',
});

async function assertLiveGrant({ wake, turnId, signal }) {
  signal?.throwIfAborted();
  if (wake?.kind !== 'self' || !turnId) throw deny();
  const root = await loadState();
  const grants = normalizePersistentMindCapabilities(root.config?.persistentMindCapabilities);
  const role = normalizePersistentMindMaintainer(root.config?.persistentMindMaintainer);
  const profile = normalizePersistentMindProfile(root.config?.persistentMindProfile);
  if (root.paused || !profile.enabled || !role.enabled || !role.appIds.includes(PORTOS_APP_ID)
    || (grants.allowedAppIds && !grants.allowedAppIds.includes(PORTOS_APP_ID))
    || !grants.readPortos || !grants.repairManagedMkserve || getDomainMode(root.config, 'cos') !== 'execute') throw deny();
}

export async function executeMindManagedMkserveRepair(context) {
  await assertLiveGrant(context);
  const permit = maintenance.admit(KIND, RESOURCE, {
    refuseIf: operations => operations.some(op => op.kind === KIND && op.resource === RESOURCE)
      ? 'A mkserve repair is already admitted or needs operator recovery.' : null,
  });
  try {
    return await permit.run(async () => {
      const receipt = await repairPinnedMkserveEngineCache({
        signal: context.signal,
        operationId: permit.id,
        authorize: async () => {
          maintenance.assertOpen();
          if (!permit.isCurrent()) throw deny();
          await assertLiveGrant(context);
        },
      });
      await context.recordCapabilityEvent?.({
        kind: 'result', id: `managed-mkserve:${permit.id}`,
        data: {
          tool: 'maintenance.repair-mkserve', success: true,
          displayText: receipt.changed ? 'Restored the pinned mkserve engine cache; original retained, runtime not started.' : 'The pinned mkserve engine cache already matches; no change.',
          managedRepair: { runtime: RESOURCE, ...receipt },
        },
      });
      return { runtime: RESOURCE, ...receipt };
    });
  } catch (error) {
    // Filesystem errors can include the user's absolute paths; keep that
    // detail out of this model-facing surface.
    if (error instanceof ServerError || context.signal?.aborted) throw error;
    throw new ServerError('mkserve cache verification or repair failed. Review the managed runtime and preserve any repair backup before retrying.', {
      status: 409, code: 'MIND_MANAGED_REPAIR_FAILED', cause: error,
    });
  } finally {
    await settleAdmissionEventually(permit, 'Mind mkserve repair');
  }
}
