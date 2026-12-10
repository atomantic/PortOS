/**
 * Starts a named Code Animation task. The Last Resort benchmark queues the HTML Pages story run at the chosen length so the locked brief is not retyped.
 * A custom benchmark task the person saved runs the same way, at its own length.
 */

import { ServerError } from '../../lib/errorHandler.js';
import {
  CODE_ANIMATION_ASSET_MODES,
  CODE_ANIMATION_TASKS,
  codeAnimationAssetMode,
  codeAnimationTask,
  codeAnimationTaskChallenge,
  presentCodeAnimationTask,
  presentCustomCodeAnimationTask,
} from '../../lib/codeAnimation/tasks.js';
import { getCustomChallenge, listCustomChallenges } from '../htmlPages/customTasks.js';
import { CREATIVE_PROVIDER_POLICIES, CREATIVE_PROVIDER_POLICY_DEFAULT } from '../../lib/codeAnimation/benchmarkParams.js';
import { creativeProviderCatalog } from '../../lib/codeAnimation/providerPolicy.js';
import { listCodeAnimationCreativeTools } from './creativeTools.js';
import { enforceCodeAnimationProvider, resolveCodeAnimationProviderPolicy } from './providerPolicy.js';

const fail = (status, code, message) => new ServerError(message, { status, code });

/** Tasks, asset modes, the provider catalog, and the creative tools a creative run may call. */
export async function describeCodeAnimationTasks() {
  const policy = await resolveCodeAnimationProviderPolicy();
  return {
    tasks: [
      ...CODE_ANIMATION_TASKS.map(presentCodeAnimationTask),
      ...(await listCustomChallenges().catch((err) => {
        console.log(`🎞️ Code animation: custom benchmark tasks not listed (${err.message})`);
        return [];
      })).map(presentCustomCodeAnimationTask),
    ],
    assetModes: CODE_ANIMATION_ASSET_MODES,
    providerPolicies: CREATIVE_PROVIDER_POLICIES,
    defaultProviderPolicy: CREATIVE_PROVIDER_POLICY_DEFAULT,
    providerPolicy: policy,
    providers: creativeProviderCatalog(),
    creativeTools: listCodeAnimationCreativeTools(),
  };
}

/**
 * Queue the benchmark for the selected local models and provider routes.
 * Provider policy is checked before any model is called. The benchmark may use music tools; picture stays in the document.
 */
export async function startCodeAnimationTask({ taskId, durationSec, models = [], routes = [], seed, providerPolicy }, deps = {}) {
  const custom = codeAnimationTask(taskId) ? null : await getCustomChallenge(taskId);
  const task = codeAnimationTask(taskId) || (custom && { ...presentCustomCodeAnimationTask(custom), kind: 'custom' });
  if (!task) throw fail(400, 'UNKNOWN_TASK', `Unknown code animation task: ${taskId}`);
  const mode = codeAnimationAssetMode(task.assetMode);
  if (!mode || mode.allowsAssets) {
    throw fail(500, 'TASK_ASSET_MODE', `Task ${taskId} is not a benchmark asset mode`);
  }
  if (!task.acceptsSeed && seed) throw fail(400, 'TASK_SEED_FORBIDDEN', 'The fixed benchmark does not take a seed');
  if (models.length + routes.length < 1) throw fail(400, 'TASK_TARGET_REQUIRED', 'Pick at least one model');

  const getProvider = deps.getProviderById || (await import('../provider/providers.js')).getProviderById;
  const startRuns = deps.startRuns || (await import('../htmlPages/index.js')).startRuns;
  const policy = await resolveCodeAnimationProviderPolicy(providerPolicy);

  for (const model of models) {
    await enforceCodeAnimationProvider({ kind: 'runtime', id: model.backend }, policy);
  }
  for (const route of routes) {
    const provider = await getProvider(route.providerId);
    if (!provider || provider.enabled === false) {
      throw fail(400, 'PROVIDER_UNAVAILABLE', `Choose an enabled AI provider (${route.providerId})`);
    }
    await enforceCodeAnimationProvider({ kind: 'llm', provider }, policy);
  }

  const storyChallenge = custom ? custom.id : codeAnimationTaskChallenge(task, durationSec);
  const runs = await startRuns({
    models,
    routes,
    storyChallenge,
    ...(task.acceptsSeed && seed ? { pages: [seed] } : {}),
  });
  console.log(`🎞️ Code animation task ${task.id} queued ${runs.length} run${runs.length === 1 ? '' : 's'} (${mode.id}, ${policy})`);
  return {
    task: custom ? presentCustomCodeAnimationTask(custom) : presentCodeAnimationTask(task, durationSec),
    assetMode: mode.id,
    allowsAssets: false,
    tools: mode.tools,
    providerPolicy: policy,
    runs,
  };
}
