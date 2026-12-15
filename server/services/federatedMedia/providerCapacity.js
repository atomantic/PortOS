/** Measure federated provider admission capacity from locally active media jobs. */

import { maintenance } from '../../lib/maintenanceAdmission.js';
import { isRemoteMediaJob, laneConcurrencyFor, listJobs } from '../mediaJobQueue/index.js';

const ACTIVE_STATUSES = new Set(['queued', 'running']);
export const OWNER_PREFIX = 'federated-media:';

// Every job this provider accepts is a local-engine render — buildQueueParams
// deliberately omits `mode`, and the cloud-CLI backends are not federatable —
// so the lane a submission lands on is decided by its kind alone. The queue
// answers how wide that lane is; the minimum across the negotiated kinds is the
// fail-closed reading if two kinds ever route differently.
// Serialized is the fail-closed answer for an empty kind list: Math.min() over
// nothing is Infinity, which serializes to null and reads as "unknown".
const federatedLaneConcurrency = (kinds) => (kinds.length === 0 ? 1 : Math.min(
  ...kinds.map((kind) => laneConcurrencyFor({ kind, params: {} })),
));

/**
 * Jobs occupying this machine's own generation lanes, and whether another fits.
 *
 * Outgoing proxy jobs consume a remote peer's capacity, not this provider's, so
 * they are excluded — counting them can deadlock two otherwise-idle peers into
 * both reporting busy while each waits on the other.
 */
export function activeQueueSnapshot(config, kinds) {
  const active = listJobs().filter((job) =>
    ACTIVE_STATUSES.has(job.status) && !isRemoteMediaJob(job)
      && !(job.status === 'queued' && job.hold),
  );
  let providerActive = 0;
  let queued = 0;
  let running = 0;
  // Only the kinds the caller negotiated, and only those actually holding a
  // lane: with the block present, an absent kind is idle. Derived from the same
  // filtered list as the slot count rather than from getQueueCapacity().byKind,
  // which also counts the outgoing proxy jobs excluded above.
  const byKind = {};
  for (const job of active) {
    if (job.owner?.startsWith(OWNER_PREFIX)) {
      providerActive += 1;
      if (job.status === 'running') running += 1; else queued += 1;
    }
    // Local work of a kind this contract does not federate (such as video stitching) still
    // holds a lane, so it counts toward `totalActive` while having no bucket —
    // which is why the two need not sum.
    //
    // This filter is a WIRE-COMPATIBILITY requirement, not just scoping: the
    // consumer validates `byKind` with a partialRecord over its own kind enum,
    // which rejects an unknown key outright. A kind the caller did not
    // negotiate would therefore invalidate the whole status payload on an older
    // consumer, not just drop that one bucket.
    if (!kinds.includes(job.kind)) continue;
    const bucket = byKind[job.kind] ?? (byKind[job.kind] = { running: 0, queued: 0 });
    bucket[job.status === 'running' ? 'running' : 'queued'] += 1;
  }
  return {
    totalActive: active.length,
    providerActive,
    queued,
    running,
    maxQueuedJobs: config.maxQueuedJobs,
    accepting: !maintenance.held() && active.length < config.maxQueuedJobs,
    maintenanceHeld: maintenance.held(),
    concurrency: federatedLaneConcurrency(kinds),
    byKind,
  };
}
