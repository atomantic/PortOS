// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildSetupSteps } from './recommendedLocalSteps.js';

const model = {
  label: 'Example model',
  downloadSize: '~4 GB',
  servedId: 'example-model',
  ollamaPullId: 'example:4b',
  specPresetId: 'example-gguf',
  modelPath: 'models/example.gguf',
};
const direct = { id: 'api', label: 'Direct API', shortLabel: 'API only' };
const cli = { id: 'example-cli', label: 'Example TUI', shortLabel: 'Example', command: 'example' };
const setup = { action: 'prepare', actionLabel: 'Prepare runtime', provisions: true };
const fleetSetup = { action: 'fleet-host-setup', actionLabel: 'Set up from existing runtime', provisions: false };

const runtimeCases = [
  ['splash', true, [
    ['missing', [['todo', 'runtime-setup']]],
    ['stopped', [['todo', 'runtime-setup']]],
    ['no model', [['blocked', null]]],
    ['ready', [['ready', null]]],
    ['blocked', [['blocked', null]]],
  ]],
  ['vllm', true, [
    ['missing', [['todo', 'runtime-setup']]],
    ['stopped', [['todo', 'runtime-setup']]],
    ['no model', [['todo', 'runtime-setup']]],
    ['ready', [['ready', null]]],
    ['blocked', [['blocked', null]]],
  ]],
  ['ollama', false, [
    ['missing', [['todo', 'runtime-setup'], ['blocked', null]]],
    ['stopped', [['todo', 'runtime-setup'], ['blocked', null]]],
    ['no model', [['ready', null], ['todo', 'pull-ollama']]],
    ['ready', [['ready', null], ['ready', null]]],
    ['blocked', [['blocked', null], ['blocked', null]]],
  ]],
  ['llama', false, [
    ['missing', [['todo', 'runtime-setup'], ['blocked', null]]],
    ['stopped', [['ready', null], ['todo', 'start-llama']]],
    ['no model', [['ready', null], ['todo', 'download-llama']]],
    ['ready', [['ready', null], ['ready', null]]],
    ['blocked', [['blocked', null], ['blocked', null]]],
  ]],
  ['mtplx', false, [
    ['missing', [['todo', 'runtime-setup'], ['blocked', null]]],
    ['stopped', [['ready', null], ['todo', 'runtime-setup']]],
    ['no model', [['ready', null], ['todo', 'runtime-setup']]],
    ['ready', [['ready', null], ['ready', null]]],
    ['blocked', [['blocked', null], ['blocked', null]]],
  ]],
];

const runtimeStates = {
  missing: {},
  stopped: { installed: true, modelPresent: true, weights: 'ready',
    setup: { action: 'start', actionLabel: 'Start runtime', provisions: false } },
  'no model': { installed: true, running: true },
  ready: { installed: true, running: true, serving: true, modelPresent: true, servedModelId: 'actual-alias' },
  blocked: { setup: { ...setup, blockedReason: 'Missing prerequisite' } },
};

function stepsFor(kind, bundlesModel, options = {}) {
  const { runtime, ...stepOptions } = options;
  return buildSetupSteps({
    status: { runtime: { kind, label: kind, endpoint: 'http://example.test/v1', setup: kind === 'vllm' ? fleetSetup : setup, ...runtime } },
    recommendation: { model, contextTarget: 32768, contextLabel: '32K context', runtime: { bundlesModel } },
    selectedOption: direct,
    ...stepOptions,
  });
}

describe.each(runtimeCases)('%s setup', (kind, bundlesModel, cases) => {
  it.each(cases)('derives ordered steps for %s', (state, expected) => {
    const steps = stepsFor(kind, bundlesModel, { runtime: runtimeStates[state] });
    const runtimeSteps = steps.slice(0, -1);
    const ids = bundlesModel ? ['runtime-model'] : ['runtime', 'model'];
    expect(steps.map(step => step.id)).toEqual([...ids, 'preset']);
    expect(runtimeSteps.map(step => [step.status, step.action?.kind ?? null])).toEqual(expected);
    if (state === 'blocked') expect(runtimeSteps[0].detail).toBe('Missing prerequisite');
    if (state === 'ready') expect(runtimeSteps.at(-1).detail).toContain('actual-alias');
  });
});

describe('setup action data', () => {
  it.each([
    ['splash', true, 'stopped', { icon: 'play', action: 'start', description: 'Starting splash with cached Example model weights.' }],
    ['vllm', true, 'missing', {
      icon: 'play', label: fleetSetup.actionLabel, urlBase: '/api/providers/fleet-host/setup', params: {},
      description: 'Use the prepared vLLM image and checkpoint, reserve the GPU, and start the shared queue.',
    }],
    ['ollama', false, 'stopped', { icon: 'play', action: 'start', label: 'Start runtime' }],
    ['llama', false, 'missing', { icon: 'download', action: 'install', label: 'Install llama' }],
    ['mtplx', false, 'missing', { icon: 'download', action: 'install', label: 'Install mtplx' }],
  ])('describes %s runtime setup', (kind, bundlesModel, state, action) => {
    expect(stepsFor(kind, bundlesModel, { runtime: runtimeStates[state] })[0].action).toMatchObject(action);
  });

  it.each([
    ['ollama', 'no model', { modelId: 'example:4b', label: 'Pull Example model (~4 GB)' }],
    ['llama', 'no model', { presetId: 'example-gguf', label: 'Download Example model (~4 GB)' }],
    ['llama', 'stopped', { params: { model: 'models/example.gguf', specType: 'none', alias: 'example-model', ctxSize: 32768 }, label: 'Start llama-server' }],
    ['mtplx', 'no model', { icon: 'download', description: 'Prepare runtime — multi-gigabyte download on first run.' }],
    ['mtplx', 'stopped', { icon: 'play', description: 'Starting MTPLX with cached checkpoint…' }],
  ])('describes %s model setup in %s state', (kind, state, action) => {
    expect(stepsFor(kind, false, { runtime: runtimeStates[state] })[1].action).toMatchObject(action);
  });
});

describe('harness and preset steps', () => {
  it.each([
    [{ installed: true, label: 'Example CLI', version: '1.0' }, 'ready', 'Example CLI v1.0 is installed.', null],
    [{ installable: true, label: 'Example CLI' }, 'todo', 'Example CLI is not installed yet.', 'install-harness'],
    [{ installable: false, blockedReason: 'Package manager unavailable' }, 'blocked', 'Package manager unavailable', null],
    [null, 'blocked', 'Install Example CLI on this machine, then refresh.', null],
  ])('derives a harness step from %j', (harnessStatus, status, detail, kind) => {
    const steps = stepsFor('ollama', false, { selectedOption: cli, harnessStatus });
    expect(steps.map(step => step.id)).toEqual(['runtime', 'model', 'harness', 'preset']);
    expect(steps[2]).toMatchObject({ status, detail, action: kind ? { kind, label: 'Install Example CLI' } : null });
  });

  it.each([
    [null, false, 'todo', 'Add & configure preset', { harnessId: 'api' }],
    [null, true, 'todo', 'Add & configure preset', { harnessId: 'api', expectedRevision: null }],
    [{ exists: true }, false, 'todo', 'Enable & configure preset', { harnessId: 'api' }],
    [{ exists: true, configured: true, revision: 'rev-1' }, true, 'ready', 'Enable & configure preset', { harnessId: 'api', expectedRevision: 'rev-1' }],
    [{ exists: true, manualRepair: true }, false, 'todo', 'Enable & configure preset', { harnessId: 'api' }],
  ])('derives the apply action for preset %j and embedded %s', (presetMeta, embedded, status, label, params) => {
    expect(stepsFor('ollama', false, { presetMeta, embedded }).at(-1)).toMatchObject({
      status,
      action: { kind: 'apply-preset', label, params },
    });
  });

  it('offers manual repair in Providers from embedded setup', () => {
    const presetMeta = { exists: true, manualRepair: true };
    expect(stepsFor('ollama', false, { presetMeta, embedded: true }).at(-1).action).toEqual({
      kind: 'link', to: '/ai/presets', label: 'Inspect customized preset in Providers',
    });
  });

  it('points a self-hosted fleet client at the shared queue', () => {
    const selectedOption = { ...cli, id: 'example+cli', fleetClientSelfHost: true };
    expect(stepsFor('vllm', true, { selectedOption }).at(-1)).toMatchObject({
      status: 'todo',
      detail: 'Wire Example to this machine’s shared queue once the host is running.',
      action: { kind: 'link', to: '/ai/fleet?fleetStep=client&selfHost=1&harness=example%2Bcli', label: 'Configure Example preset' },
    });
  });

  it('waits for dedicated-host setup to wire the initial Direct API preset', () => {
    expect(stepsFor('vllm', true).at(-1)).toMatchObject({
      status: 'blocked',
      detail: 'Dedicated host setup creates and wires this Direct API provider automatically with the host API key.',
      action: null,
    });
    expect(stepsFor('vllm', true, { presetMeta: { exists: true } }).at(-1).action.kind).toBe('apply-preset');
  });
});
