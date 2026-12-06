/** Explicit opt-ins for deterministic scheduled scripts. Never replay an arbitrary script or shell command. */
import { readEidoverseResidentCredential } from '../../lib/eidoverse/eidoverseResidentCredentials.js';
import { loadLateBoundService } from '../../lib/lateBoundServices.js';
const EIDOVERSE_ENROLLMENT = Object.freeze({
  code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED',
  reason: 'Enroll this PortOS instance’s Eidoverse resident. Its server has no agent credential.',
  remedy: 'On the Eidoverse page, select the world and choose Connect resident, or use Resolve with agent. For custom endpoints, configure the server-side agent credential instead. The next scheduled projection verifies recovery.',
  link: '/eidoverse',
})

function isWorldProjection(job) {
  return job.type === 'script' && job.scriptHandler === 'eidoverse-projection'
}

/** A v4 enrollment refusal is authoritative; older worlds can work without a token. */
export async function checkScriptRecoveryBlock(job) {
  if (!isWorldProjection(job) || job.lastStatus !== 'blocked_config'
    || job.lastStatusCode !== EIDOVERSE_ENROLLMENT.code) return null
  const { readSelectedEidoverseWorld } = await loadLateBoundService('eidoverseWorld')
  const world = await readSelectedEidoverseWorld()
  return readEidoverseResidentCredential('agent', process.env, undefined, world) ? null : EIDOVERSE_ENROLLMENT
}

export function classifyScriptRecovery(job, error) {
  if (!isWorldProjection(job)) return {}
  // Execution wraps the service error; never use arbitrary thrown prose to
  // suppress an incident or to decide that a side-effecting retry is safe.
  const code = error?.cause?.code ?? error?.code
  if (code === EIDOVERSE_ENROLLMENT.code) return { block: EIDOVERSE_ENROLLMENT }
  // Projection takes the world lock and its applicator rolls failed writes
  // back before retry. Only typed connection errors are eligible.
  return { retryable: code === 'EIDOVERSE_WORLD_UNAVAILABLE' }
}
