/** Explicit opt-ins for deterministic scheduled scripts. Never replay an arbitrary script or shell command. */
const EIDOVERSE_ENROLLMENT = Object.freeze({
  code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED',
  reason: 'Enroll the PortOS resident in Eidoverse and configure its server-side agent credential.',
  remedy: 'Set PORTOS_EIDOVERSE_AGENT_TOKEN in the PortOS server environment after enrolling the resident, then restart PortOS to load it. The next scheduled projection verifies recovery.',
  link: '/eidoverse',
})

function isWorldProjection(job) {
  return job.type === 'script' && job.scriptHandler === 'eidoverse-projection'
}

/** A v4 enrollment refusal is authoritative; older worlds can work without a token. */
export function checkScriptRecoveryBlock(job, env = process.env) {
  if (isWorldProjection(job) && job.lastStatus === 'blocked_config'
    && job.lastStatusCode === EIDOVERSE_ENROLLMENT.code && !env.PORTOS_EIDOVERSE_AGENT_TOKEN?.trim()) {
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
