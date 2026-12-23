/** Whether this machine can run trusted-local Blender, read from the shared Code Animation execution report. */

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
