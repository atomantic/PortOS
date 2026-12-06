/** Explicit opt-ins for deterministic scheduled scripts. Never replay an arbitrary script or shell command. */
import { readEidoverseResidentCredential } from '../../lib/eidoverse/eidoverseResidentCredentials.js';
const EIDOVERSE_ENROLLMENT = Object.freeze({
  code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED',
  reason: 'Enroll this PortOS instance’s Eidoverse resident. Its server has no agent credential.',
  remedy: 'Open Eidoverse for resident setup or Resolve with agent. After enrollment, configure PORTOS_EIDOVERSE_AGENT_TOKEN for the server. The next scheduled projection verifies recovery.',
  link: '/eidoverse',
})

function isWorldProjection(job) {
  return job.type === 'script' && job.scriptHandler === 'eidoverse-projection'
}

/** A v4 enrollment refusal is authoritative; older worlds can work without a token. */
export function checkScriptRecoveryBlock(job, env = process.env) {
  if (isWorldProjection(job) && job.lastStatus === 'blocked_config'
    && job.lastStatusCode === EIDOVERSE_ENROLLMENT.code && !readEidoverseResidentCredential('agent', env)) {
    return EIDOVERSE_ENROLLMENT
  }
  return null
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
