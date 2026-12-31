/**
 * Private text sent to a model on this machine stays on this machine when that model fails (#26279).
 * The five features and the prompt runner are real; only the provider transport is a double, so no
 * provider is called. A hosted provider is enabled and offered as the fallback in every case.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { SPLASH_ORIGIN } from '../lib/splashRuntime.js';

const tempRoot = createTempDataRoot('portos-local-run-');

vi.mock('../lib/fileUtils.js', async () => ({
  ...makePathsProxy(await vi.importActual('../lib/fileUtils.js'), { dataRoot: tempRoot }),
  dirSize: async () => 100,
}));
vi.mock('./promptService.js', () => ({ buildPrompt: async (name) => `STAGE:${name}` }));
vi.mock('./instanceIdentity.js', () => ({ getInstanceId: async () => 'local-instance' }));
vi.mock('./ownTextDecisions.js', () => ({ resolveOwnTextMode: async () => 'disabled' }));
vi.mock('./domainUsage.js', () => ({ getDomainBudgetStatus: async () => ({ withinBudget: true }), recordDomainUsage: async () => {} }));
vi.mock('./cos/cosState.js', () => ({ getDomainAutonomyMode: async () => 'execute' }));
// What the system resource report reads: one purgeable data category and nothing from the machine.
vi.mock('../lib/db.js', () => ({ query: async () => ({ rows: [] }) }));
vi.mock('./dataManager.js', () => ({ getDataOverview: async () => ({ categories: [
  { key: 'cache', label: 'Cache', size: 100, deletable: true, purgeScope: 'category', description: 'Rebuilt when needed' },
] }) }));
vi.mock('./modelDeduplication.js', () => ({ scanModelDuplicates: async () => null }));
vi.mock('./mediaModelStorage.js', () => ({ listHfModelStorage: async () => null, listLoraStorage: async () => null }));
vi.mock('./modelStoreStorage.js', () => ({ listModelStore: async () => null }));
vi.mock('./ollamaDiskImport.js', () => ({ listStoredModels: async () => null }));
vi.mock('./ollamaManager.js', () => ({
  checkOllamaAvailable: async () => null, getLoadedModels: async () => null, getModelsDir: () => tempRoot, getLastLoadedModelsError: () => null,
}));
vi.mock('./lmStudioManager.js', () => ({
  checkLMStudioAvailable: async () => null, getAvailableModels: async () => null, listStoredModels: async () => null,
  getLoadedModels: async () => null, getModelsDir: async () => tempRoot,
}));
vi.mock('./mediaJobQueue/index.js', () => ({ getQueueCapacity: () => ({ totals: { queued: 0, running: 0 }, byKind: {} }) }));
vi.mock('./cos/cosAgentLifecycle.js', () => ({ getAgents: async () => [] }));
vi.mock('./cos/cosTaskStore.js', () => ({ getAllTasks: async () => null }));
vi.mock('./cos/cos.js', () => ({ getStatus: async () => null }));
vi.mock('./modelManifest.js', () => ({ getModelManifest: async () => null, reconcileModelManifest: async () => null }));

const { apiProvider, ERROR_CATEGORIES, providers, runner, toolkitState } = await import('./fixtures/promptRunner.testFixtures.js');
const { refreshScorecardNarrative } = await import('./goalScorecard.js');
const { captureThought, retryClassification } = await import('./brain/brain.js');
const { brainEvents, getInboxLogById } = await import('./brain/brainStorage.js');
const { generateVerbalFluency } = await import('./meatspace/meatspacePostLlm.js');
const { mergeFieldsWithAI } = await import('./recordMergeAI.js');
const { materializeComposite } = await import('./compositeProviders.js');
const { isLocalOnlyModel } = await import('../lib/provider/localOnlyModel.js');
const { triageSystemResources } = await import('./systemResources.js');

// The daemon lists a model it runs on a hosted service first: it must not replace a local one either.
const local = apiProvider({ id: 'local-api', name: 'Local', endpoint: 'http://localhost:9999/v1', enabled: true, defaultModel: 'old-model', models: ['example:120b-cloud', 'example-model'] });
const hosted = apiProvider({ id: 'hosted-api', name: 'Hosted', endpoint: 'https://hosted.example.com/v1', enabled: true, defaultModel: 'hosted-model', models: ['hosted-model'] });
const other = apiProvider({ id: 'other-api', name: 'Other', endpoint: 'https://other.example.com/v1', enabled: true, defaultModel: 'other-model', models: ['other-model'] });

/** A "Custom combination" (`direct.api@<slug>`) as the server composes it, its key non-enumerable. */
const combination = ({ slug, definitionId = slug, apiKey, baseUrl, models = ['old-model', 'example-model'] }) => {
  const connection = { slug, definitionId, enabled: true, credentials: apiKey ? { apiKey } : {},
    transports: { openai: { baseUrl } }, catalog: { state: 'known', models } };
  return materializeComposite(`direct.api@${slug}`, { graph: { connections: [connection] }, settings: {}, bootstraps: {}, env: {} }).record;
};
const LM_STUDIO = { slug: 'lmstudio', apiKey: 'lm-studio', baseUrl: 'http://localhost:1234/v1' };
const SGLANG = { slug: 'sglang', apiKey: 'sglang', baseUrl: 'http://127.0.0.1:18021/v1' };
const OLLAMA = { slug: 'ollama', apiKey: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' };
const SPLASH = { slug: 'splash', apiKey: 'splash', baseUrl: `${SPLASH_ORIGIN}/v1` };
const managedSplash = (port) => ({ slug: `splash-${port}`, definitionId: 'splash', apiKey: 'local-only', baseUrl: `http://127.0.0.1:${port}/v1` });
const ELSEWHERE = 'https://hosted.example.com/v1';
const REMOTE_LM_STUDIO = { ...LM_STUDIO, slug: 'remote-lmstudio', definitionId: 'lmstudio', baseUrl: ELSEWHERE };

/** Capture a thought and wait for its background classification to settle. */
const settled = async (start) => {
  const done = once(brainEvents, 'classified');
  const { inboxLog } = await start();
  await done;
  return getInboxLogById(inboxLog.id);
};
const capture = ({ id, defaultModel }) => settled(() => captureThought('Example thought', id, defaultModel));

const FEATURES = {
  'goal scorecard': { run: ({ id }) => refreshScorecardNarrative(id), reply: 'An example narrative.' },
  'Brain capture': { run: capture, reply: '{"destination":"ideas","confidence":0.9,"title":"Example thought","extracted":{"title":"Example thought"}}' },
  'health drill': { run: ({ id }) => generateVerbalFluency({ count: 1 }, id), reply: '{"categories":[{"category":"Animals","minExpected":15,"examples":["dog","cat","elephant"]}]}' },
  'record merge': {
    run: ({ id }) => mergeFieldsWithAI({ kind: 'series', survivor: { name: 'A', logline: 'One' }, loser: { name: 'B', logline: 'Two' }, fields: ['logline'], providerId: id }),
    reply: '{"merged":{"logline":"One and two"}}',
  },
  'system resource advice': { run: ({ id }) => triageSystemResources({ providerId: id }), reply: '{"summary":"Clear the cache.","recommendations":[],"cautions":[]}' },
};
const EACH = Object.entries(FEATURES);

const calls = () => runner.executeApiRun.mock.calls.map(([{ provider, model }]) => `${provider.id}:${model}`);
/** The transport: `answer(provider, model)` returns the text, or a failure `{ error, category }`. */
const transport = (answer) => runner.executeApiRun.mockImplementation(async ({ provider, model, onData, onComplete }) => {
  const reply = answer(provider, model);
  if (typeof reply === 'string') {
    onData(reply);
    onComplete({ success: true });
  } else onComplete({ success: false, error: reply.error, errorAnalysis: { category: reply.category } });
});
const unreachable = { error: 'The chosen provider is not reachable', category: ERROR_CATEGORIES.NETWORK_ERROR };

beforeEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(join(tempRoot, 'insights'), { recursive: true });
  writeFileSync(join(tempRoot, 'insights', 'goal-scorecard.json'), JSON.stringify({
    weekStart: '2026-07-06', goals: [], trend: [],
    totals: { alignedSeconds: 3600, unalignedSeconds: 0, totalSeconds: 3600, alignedHours: 1, unalignedHours: 0, alignedShare: 1, eventCount: 1 },
  }));
  const all = [local, hosted, other, combination(LM_STUDIO), combination(REMOTE_LM_STUDIO)];
  providers.getProviderById.mockImplementation(async (id) => all.find((provider) => provider.id === id) ?? null);
  providers.getAllProviders.mockResolvedValue({ activeProvider: local.id, providers: all });
  toolkitState.getAIToolkitInstance.mockReturnValue({ services: { providerStatus: {
    isAvailable: vi.fn(() => true),
    markUnavailable: vi.fn(async () => {}),
    markUsageLimit: vi.fn(async () => {}),
    getFallbackProvider: vi.fn(() => ({ provider: other, source: 'provider' })),
  } } });
});
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe.each(EACH)('%s', (_name, { run, reply }) => {
  it('sends a hosted provider nothing when the local one fails', async () => {
    transport((provider) => (provider.id === local.id ? unreachable : reply));
    await run(local).catch(() => {});
    expect(calls()).toEqual(['local-api:old-model']);
  });

  it('sends a hosted provider nothing when an LM Studio combination fails', async () => {
    const chosen = combination(LM_STUDIO);
    transport((provider) => (provider.id === chosen.id ? unreachable : reply));
    await run(chosen).catch(() => {});
    expect(calls()).toEqual(['direct.api@lmstudio:old-model']);
  });

  it('uses another local model of the same provider when the saved one is gone', async () => {
    transport((_provider, model) => (model === 'old-model'
      ? { error: "model 'old-model' not found", category: ERROR_CATEGORIES.MODEL_NOT_FOUND } : reply));
    await run(local);
    expect(calls()).toEqual(['local-api:old-model', 'local-api:example-model']);
  });

  it('still falls back when a hosted provider was chosen', async () => {
    transport((provider) => (provider.id === hosted.id ? unreachable : reply));
    await run(hosted);
    expect(calls()).toEqual(['hosted-api:hosted-model', 'other-api:other-model']);
  });
});

it('still falls back when a hosted combination was chosen', async () => {
  const chosen = combination(REMOTE_LM_STUDIO);
  transport((provider) => (provider.id === chosen.id ? unreachable : FEATURES['Brain capture'].reply));
  await capture(chosen);
  expect(calls()).toEqual(['direct.api@remote-lmstudio:old-model', 'other-api:other-model']);
});

it.each([
  ['LM Studio', LM_STUDIO], ['SGLang', SGLANG], ['Ollama', OLLAMA], ['Splash', SPLASH],
  ['a managed Splash instance', managedSplash(8001)], ['a second managed Splash instance', managedSplash(8004)],
])('counts a combination on %s with its shipped key as local', (_name, service) => {
  expect(isLocalOnlyModel(combination(service), 'example-model')).toBe(true);
});

it.each([
  ...[LM_STUDIO, SGLANG, OLLAMA, SPLASH].flatMap((service) => [
    [`another key on ${service.slug}`, combination({ ...service, apiKey: 'example-key' })],
    [`${service.slug} at another address`, combination({ ...service, baseUrl: ELSEWHERE })],
  ]),
  ['another local service with a borrowed key', combination({ ...SGLANG, apiKey: 'lm-studio' })],
  ['Splash on another port', combination({ ...SPLASH, baseUrl: 'http://127.0.0.1:9999/v1' })],
  ['a managed Splash key on another port', combination({ ...managedSplash(8004), baseUrl: 'http://127.0.0.1:9999/v1' })],
  ...[[LM_STUDIO, 'lmstudioBacked'], [SPLASH, 'splashBacked']].map(([service, marker]) => [
    `a saved preset marked ${marker} under another id`,
    apiProvider({ id: 'example-preset', endpoint: service.baseUrl, apiKey: service.apiKey, [marker]: true }),
  ]),
])('does not count %s as local', (_name, provider) => {
  expect(provider).toBeTruthy();
  expect(isLocalOnlyModel(provider, 'example-model')).toBe(false);
});

it('keeps a capture whose local model failed in the inbox, to be sent again', async () => {
  transport(() => unreachable);
  const failed = await capture(local);
  expect(failed).toMatchObject({ capturedText: 'Example thought', status: 'needs_review', error: { message: unreachable.error } });

  transport(() => FEATURES['Brain capture'].reply);
  expect(await settled(() => retryClassification(failed.id, local.id, local.defaultModel))).toMatchObject({ status: 'filed', filed: { destination: 'ideas' } });
  expect(calls()).toEqual(['local-api:old-model', 'local-api:old-model']);
});

it('asks the same local model once more for an answer that is not in the asked format', async () => {
  const replies = ['Clear the cache.', FEATURES['system resource advice'].reply];
  transport(() => replies.shift());
  expect((await triageSystemResources({ providerId: local.id })).triage.summary).toBe('Clear the cache.');
  expect(calls()).toEqual(['local-api:old-model', 'local-api:old-model']);
});
