import { describe, expect, it } from 'vitest';
import {
  DECISION_CLASSIFIER_ENGINES,
  DECISION_CLASSIFIER_ENGINE_IDS,
  DECISION_ENGINE_STATES,
  decisionEngineState,
  recommendDecisionClassifiers,
  reduceJevStatus,
  reduceLayaStatus,
} from './decisionClassifiers.js';

const appleSilicon = (totalMemoryGb) => ({ platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb, cuda: { status: 'absent', gpus: [], maxVramGb: null } });
const cudaHost = (platform, maxVramGb, status = 'available') => ({ platform, arch: 'x64', appleSilicon: false, totalMemoryGb: 64, cuda: { status, gpus: [], maxVramGb } });
const engine = (result, id) => result.engines.find((entry) => entry.id === id);

describe('decision-classifier engine registry', () => {
  it('lists Jev as the accurate engine and Laya-MLX as the fast one, each with its manage path', () => {
    expect(DECISION_CLASSIFIER_ENGINE_IDS).toEqual(['jev', 'laya-mlx']);
    expect(DECISION_CLASSIFIER_ENGINES.map(({ id, role, managePath }) => ({ id, role, managePath }))).toEqual([
      { id: 'jev', role: 'accurate', managePath: '/models/decision-classifiers/jev' },
      { id: 'laya-mlx', role: 'fast', managePath: '/models/decision-classifiers/laya-mlx' },
    ]);
    for (const descriptor of DECISION_CLASSIFIER_ENGINES) {
      expect(descriptor).toMatchObject({ name: expect.any(String), footprint: expect.any(String), contextLimit: expect.any(String), platform: expect.any(String) });
    }
  });
});

describe('recommendDecisionClassifiers', () => {
  it('recommends Jev with Laya-MLX as its companion on Apple Silicon with 32 GB or more', () => {
    for (const memory of [32, 128]) {
      const result = recommendDecisionClassifiers(appleSilicon(memory));
      expect(result).toMatchObject({ primary: 'jev', companion: 'laya-mlx' });
      expect(engine(result, 'jev')).toMatchObject({ supported: true, recommended: true });
      expect(engine(result, 'laya-mlx')).toMatchObject({ supported: true, recommended: true });
    }
  });

  it('recommends Laya-MLX alone on smaller Apple Silicon and keeps Jev supported but not recommended', () => {
    for (const memory of [8, 31, null]) {
      const result = recommendDecisionClassifiers(appleSilicon(memory));
      expect(result).toMatchObject({ primary: 'laya-mlx', companion: null });
      expect(engine(result, 'jev')).toMatchObject({ supported: true, recommended: false });
      expect(engine(result, 'jev').reason).toContain('9 GB');
      expect(engine(result, 'laya-mlx')).toMatchObject({ supported: true, recommended: true });
    }
  });

  it('recommends Jev alone on a Windows or Linux CUDA host with 12 GB of VRAM or more', () => {
    for (const platform of ['win32', 'linux']) {
      const result = recommendDecisionClassifiers(cudaHost(platform, 12));
      expect(result).toMatchObject({ primary: 'jev', companion: null });
      expect(engine(result, 'jev')).toMatchObject({ supported: true, recommended: true });
      expect(engine(result, 'laya-mlx')).toMatchObject({ supported: false, recommended: false });
    }
  });

  it('recommends no local engine anywhere else and says decisions stay on the chat provider', () => {
    const hosts = [
      cudaHost('linux', 11),
      cudaHost('linux', 24, 'unknown'),
      cudaHost('win32', null, 'absent'),
      { platform: 'darwin', arch: 'x64', appleSilicon: false, totalMemoryGb: 64, cuda: { status: 'absent' } },
      {},
      null,
    ];
    for (const host of hosts) {
      const result = recommendDecisionClassifiers(host);
      expect(result).toMatchObject({ primary: null, companion: null });
      expect(result.reason).toContain('chat provider');
      expect(engine(result, 'jev')).toMatchObject({ supported: true, recommended: false });
      expect(engine(result, 'laya-mlx')).toMatchObject({ supported: false, recommended: false });
    }
  });

  it('never recommends Laya-MLX off Apple Silicon and gives every engine row a reason', () => {
    const hosts = [appleSilicon(64), appleSilicon(16), cudaHost('linux', 48), cudaHost('win32', 16), cudaHost('linux', 4), {}];
    for (const host of hosts) {
      const result = recommendDecisionClassifiers(host);
      const laya = engine(result, 'laya-mlx');
      if (host.appleSilicon !== true) {
        expect(laya.recommended).toBe(false);
        expect([result.primary, result.companion]).not.toContain('laya-mlx');
      }
      expect(result.engines.map((entry) => entry.id)).toEqual(DECISION_CLASSIFIER_ENGINE_IDS);
      for (const entry of result.engines) expect(entry.reason).toMatch(/\S.*\.$/);
    }
  });
});

describe('reduceJevStatus', () => {
  it('reports a ready runtime with no issue', () => {
    expect(reduceJevStatus({ ready: true, setupState: 'ready', runtimeIssue: null })).toEqual({ supported: true, ready: true, setupState: 'ready', issue: null });
  });

  it('carries the runtime issue of an incomplete setup, such as a package-version mismatch', () => {
    const runtimeIssue = { code: 'package-version-mismatch', message: 'Installed scorer package versions do not match the pinned runtime.', action: 'Repair jev to install the expected versions.' };
    expect(reduceJevStatus({ ready: false, setupState: 'incomplete', runtimeIssue })).toEqual({ supported: true, ready: false, setupState: 'incomplete', issue: runtimeIssue });
  });

  it('falls back to the last install failure, then to a generic repair hint', () => {
    const lastInstallFailure = { code: 'model-download-failed', message: 'The model download failed.', action: 'Check the network.', stage: 'model' };
    expect(reduceJevStatus({ ready: false, setupState: 'incomplete', runtimeIssue: null, lastInstallFailure }).issue)
      .toEqual({ code: 'model-download-failed', message: 'The model download failed.', action: 'Check the network.' });
    expect(reduceJevStatus({ ready: false, setupState: 'incomplete' }).issue).toMatchObject({ code: 'jev-setup-incomplete', action: expect.stringContaining('Repair') });
  });

  it('reports not installed without an issue', () => {
    expect(reduceJevStatus({ ready: false, setupState: 'not-installed', runtimeIssue: null })).toEqual({ supported: true, ready: false, setupState: 'not-installed', issue: null });
  });

  it('keeps an isolated server distinct from not installed', () => {
    expect(reduceJevStatus({ ready: false, available: false, reason: 'Sidecars belong to the primary install.' })).toEqual({
      supported: true, ready: false, setupState: 'unavailable', issue: { code: 'jev-unavailable', message: 'Sidecars belong to the primary install.', action: null },
    });
  });
});

describe('reduceLayaStatus', () => {
  it('reports an unsupported platform before anything else', () => {
    expect(reduceLayaStatus({ supported: false, ready: false, installError: 'laya-install-model-failed' })).toMatchObject({ supported: false, ready: false, setupState: 'unsupported', issue: { code: 'laya-unsupported' } });
    expect(reduceLayaStatus(null)).toMatchObject({ supported: false, setupState: 'unsupported' });
  });

  it('reports ready, installing and not installed', () => {
    expect(reduceLayaStatus({ supported: true, ready: true, installing: false, installError: null })).toEqual({ supported: true, ready: true, setupState: 'ready', issue: null });
    expect(reduceLayaStatus({ supported: true, ready: false, installing: true, installError: null })).toEqual({ supported: true, ready: false, setupState: 'installing', issue: null });
    expect(reduceLayaStatus({ supported: true, ready: false, installing: false, installError: null })).toEqual({ supported: true, ready: false, setupState: 'not-installed', issue: null });
  });

  it('names the failed install stage and keeps a still-working install ready', () => {
    expect(reduceLayaStatus({ supported: true, ready: false, installing: false, installError: 'laya-install-model-failed' })).toEqual({
      supported: true, ready: false, setupState: 'incomplete',
      issue: { code: 'laya-install-model-failed', message: 'The last Laya-MLX install failed at the model stage.', action: 'Repair Laya-MLX to retry.' },
    });
    expect(reduceLayaStatus({ supported: true, ready: true, installing: false, installError: 'laya-install-python-failed' })).toMatchObject({ ready: true, setupState: 'ready', issue: { code: 'laya-install-python-failed' } });
  });
});

describe('decisionEngineState', () => {
  it('reads an isolated server as unavailable for Laya-MLX, as it does for Jev', () => {
    expect(reduceLayaStatus({ supported: true, ready: true, installing: false, installError: null, available: false, reason: 'Isolated server.' })).toEqual({
      supported: true, ready: false, setupState: 'unavailable', issue: { code: 'laya-unavailable', message: 'Isolated server.', action: null },
    });
    // A platform that cannot run it stays unsupported, isolated or not.
    expect(reduceLayaStatus({ supported: false, ready: false, available: false })).toMatchObject({ supported: false, setupState: 'unsupported' });
  });

  it.each([
    ['ready', reduceJevStatus({ ready: true, setupState: 'ready' })],
    ['ready', reduceLayaStatus({ supported: true, ready: true, installing: false, installError: null })],
    // A working install whose last repair attempt failed still answers.
    ['ready', reduceLayaStatus({ supported: true, ready: true, installing: false, installError: 'laya-install-python-failed' })],
    ['not-installed', reduceJevStatus({ ready: false, setupState: 'not-installed' })],
    ['not-installed', reduceJevStatus({})],
    ['not-installed', reduceLayaStatus({ supported: true, ready: false, installing: false, installError: null })],
    ['needs-repair', reduceJevStatus({ ready: false, setupState: 'incomplete' })],
    ['needs-repair', reduceLayaStatus({ supported: true, ready: false, installing: false, installError: 'laya-install-model-failed' })],
    // A status that could not be read: something is wrong, and "not installed" would send the operator to install over it.
    ['needs-repair', { supported: null, ready: false, setupState: 'unknown', issue: null }],
    ['needs-repair', null],
    ['installing', reduceLayaStatus({ supported: true, ready: false, installing: true, installError: null })],
    // Mid-reinstall the previous files still pass the readiness check, and the worker refuses every score.
    ['installing', reduceLayaStatus({ supported: true, ready: true, installing: true, installError: null })],
    ['unsupported', reduceLayaStatus({ supported: false, ready: false })],
    ['unsupported', reduceJevStatus({ available: false, reason: 'Isolated server.' })],
    ['unsupported', reduceLayaStatus({ supported: true, ready: true, available: false })],
  ])('reads %s from %j', (state, status) => {
    expect(DECISION_ENGINE_STATES).toContain(state);
    expect(decisionEngineState(status)).toBe(state);
  });
});
