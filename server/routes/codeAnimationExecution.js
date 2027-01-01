/**
 * Code Animation production execution capability (#9388).
 *
 *   GET  /api/code-animation/execution         platform mechanism, tools, lane readiness, last check;
 *                                              after a restart the first read waits while an unchanged,
 *                                              previously checked configuration re-runs its own check
 *   GET  /api/code-animation/execution/blender-candidates   installed Blender apps (host control)
 *   PUT  /api/code-animation/execution/tools   operator-owned installed-tool paths (host control)
 *   GET  /api/code-animation/execution/agent-blender?provider=   what is known about Blender in that provider's agent sandbox; starts nothing
 *   POST /api/code-animation/execution/agent-blender   {"provider"?} check it now (host control)
 *   POST /api/code-animation/execution/probe   run the adversarial containment check (host control)
 *
 * Packages never reach these routes' choices: they cannot name an executable,
 * install command or mount. Nothing here calls a provider.
 */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { isProcessProvider } from '../lib/provider/providerTypes.js';
import { withoutPaths } from '../lib/objects.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { abortSignalFromResponse } from '../lib/requestAbort.js';
import { validateRequest } from '../lib/validateRequest.js';
import { codeAnimationExecutionToolsSchema, blenderAgentRouteSchema } from '../lib/codeAnimation/containment.js';
import {
  getCodeAnimationExecution, probeCodeAnimationExecution, setCodeAnimationExecutionTools,
} from '../services/codeAnimation/execution.js';

const router = Router();

// Readiness is open. The executable's path and fingerprint are the operator's, as in Settings.
const OPERATOR_FIELDS = ['executable', 'fingerprint'].flatMap((field) => [`tools.blender.${field}`, `probe.tools.blender.${field}`]);

router.get('/', asyncHandler(async (req, res) => {
  const execution = await getCodeAnimationExecution();
  res.json(requestHasHostControl(req) ? execution : withoutPaths(execution, ...OPERATOR_FIELDS));
}));

router.get('/blender-candidates', asyncHandler(async (_req, res) => {
  const { getInstalledBlenderCandidates } = await import('../services/softwareInventory.js');
  res.json({ candidates: await getInstalledBlenderCandidates() });
}));

// The agent a pick would launch; no pick is the active provider, as it is for the task itself.
async function agentProvider({ provider }) {
  const { requirePickedProvider } = await import('../services/provider/pickedProvider.js');
  const { getActiveProvider } = await import('../services/provider/providers.js');
  return requirePickedProvider(provider || (await getActiveProvider())?.id || 'default', isProcessProvider, 'not an agent that can run local tools');
}

router.get('/agent-blender', asyncHandler(async (req, res) => {
  const provider = await agentProvider(validateRequest(blenderAgentRouteSchema, req.query));
  const { knownBlenderAgentReadiness } = await import('../services/blenderWorkspace/agentReadiness.js');
  res.json({ readiness: await knownBlenderAgentReadiness(provider) });
}));

router.post('/agent-blender', asyncHandler(async (req, res) => {
  const provider = await agentProvider(validateRequest(blenderAgentRouteSchema, req.body ?? {}));
  const { checkBlenderAgentReadiness } = await import('../services/blenderWorkspace/agentReadiness.js');
  const readiness = await checkBlenderAgentReadiness(provider, { refresh: true, signal: abortSignalFromResponse(res) });
  console.log(`🧊 Blender agent check: ${readiness.summary}`);
  if (!res.writableEnded && !res.destroyed) res.json({ readiness });
}));

router.put('/tools', asyncHandler(async (req, res) => {
  res.json(await setCodeAnimationExecutionTools(validateRequest(codeAnimationExecutionToolsSchema, req.body ?? {})));
}));

router.post('/probe', asyncHandler(async (_req, res) => {
  res.json(await probeCodeAnimationExecution());
}));

export default router;
