/** Whether this machine can run trusted-local Blender, read from the shared Code Animation execution report. */

export const BLENDER_CHECK_NEEDS_TRUSTED_LOCAL = 'PortOS native Blender checks need Blender in Trusted local mode. Switch the execution mode under Blender setup (Code Animation > Production) and run the execution check.';

/** `{ ready, reason, executionMode, engine, version }`; `needsTrustedLocal` is the reason given in any other mode. */
export async function readBlenderTool(needsTrustedLocal) {
  const { getCodeAnimationExecution } = await import('../codeAnimation/execution.js');
  const execution = await getCodeAnimationExecution();
  const trusted = execution.executionMode === 'trusted-local';
  const lane = execution.lanes.blender;
  return {
    ready: trusted && lane.ready === true,
    reason: trusted ? lane.reason || null : needsTrustedLocal,
    executionMode: execution.executionMode,
    engine: execution.tools?.blender?.engine ?? null,
    version: execution.probe?.tools?.blender?.version || null,
  };
}
