import { describe, expect, it } from 'vitest';
import { describeRecipes } from './setupRecipes.js';

const row = (id, facts, onboarding) => describeRecipes({ [id]: facts }, onboarding).find(recipe => recipe.id === id);
const voice = (overrides = {}) => ({
  enabled: true, sttEngine: 'whisper', ttsEngine: 'piper',
  services: { llm: { ok: true }, piper: { ok: true } },
  binaries: { whisper: '/bin/whisper-server', piper: '/bin/piper' }, models: { sttModel: 'model.bin', ttsVoice: 'alba.onnx' },
  ...overrides,
});
const localImage = (runtime, cache = { cached: true, integrity: { status: 'ok' } }) => ({
  mode: 'local', runtime: { modelId: 'flux', model: { name: 'FLUX' }, runtimeLabel: 'Torch', ...runtime }, cache,
});
const localVideo = ({ runtime, cache, compatibility = 'compatible' } = {}) => ({
  mode: 'local', model: { id: 'ltx', name: 'LTX', hardwareCompatibility: { state: compatibility, reasons: ['Needs 32 GB'] } },
  runtime: { label: 'LTX MLX', installed: true, binaryPresent: true, current: true, upgradeAvailable: false, ...runtime },
  cache: { cached: true, status: 'ok', ...cache },
});

describe('broader setup recipe states', () => {
  it.each([
    ['ready', voice(), 'configured'],
    ['enabled is not ready without a voice', voice({ services: { llm: { ok: true }, piper: { ok: false } } }), 'partly_set_up'],
    ['operationally stopped LLM', voice({ services: { llm: { ok: false }, piper: { ok: true } } }), 'partly_set_up'],
    ['installed but off', voice({ enabled: false }), 'partly_set_up'],
    ['fresh', voice({ enabled: false, binaries: { whisper: null, piper: null }, models: { sttModel: null }, services: { llm: { ok: false }, piper: { ok: false } } }), 'not_set_up'],
    ['missing observation', null, 'check_unavailable'],
  ])('Voice Call: %s', (_label, facts, state) => expect(row('voice-call', facts).state).toBe(state));

  it('notes that browser speech may need the network', () => {
    expect(row('voice-call', voice({ sttEngine: 'web-speech', binaries: { whisper: null } })).detail).toMatch(/browser's maker/);
  });

  it.each([
    [{ supported: false }, 'unavailable'],
    [{ supported: true, installed: false, phase: 'installing' }, 'partly_set_up'],
    [{ supported: true, installed: true, updateAvailable: true }, 'partly_set_up'],
    [{ supported: true, installed: true, phase: 'stopped' }, 'configured'],
    [{ supported: true, installed: false, phase: 'idle' }, 'not_set_up'],
  ])('avatar %o', (facts, state) => expect(row('voice-avatar', facts).state).toBe(state));

  it.each([
    [{ installed: false, enabled: false, install: { supported: false, reason: 'Needs Apple Silicon' } }, 'unavailable'],
    [{ installed: true, enabled: false, install: { supported: true } }, 'partly_set_up'],
    [{ installed: true, enabled: true, install: { supported: true } }, 'configured'],
    [{ installed: false, enabled: false, install: { supported: true, busy: true } }, 'partly_set_up'],
  ])('realtime %o', (facts, state) => expect(row('voice-realtime', facts).state).toBe(state));

  it.each([
    ['ready with weights', localImage({ readiness: 'ready' }), 'configured'],
    ['runtime ready, weights unverifiable', localImage({ readiness: 'ready' }, { cached: null }), 'check_unavailable'],
    ['runtime ready, weights missing', localImage({ readiness: 'ready' }, { cached: false }), 'partly_set_up'],
    ['old runtime is repair even with weights', localImage({ readiness: 'unavailable', reason: 'installed but too old', remedy: { kind: 'install-torch-venv', label: 'Update runtime' } }), 'partly_set_up'],
    ['no runtime', localImage({ readiness: 'unavailable', reason: 'not installed', remedy: { kind: 'install-torch-venv', label: 'Install runtime' } }), 'not_set_up'],
    ['incompatible hardware', localImage({ readiness: 'unavailable', reason: 'Needs 24 GB', remedy: { kind: 'choose-model' } }), 'unavailable'],
    ['unknown hardware', localImage({ readiness: 'unknown' }), 'check_unavailable'],
    ['configured hosted provider', { mode: 'grok', external: { configured: true } }, 'configured'],
    ['no SD API on a fresh install', { mode: 'external', external: { configured: false } }, 'not_set_up'],
  ])('image: %s', (_label, facts, state) => expect(row('image-gen', facts).state).toBe(state));

  it.each([
    ['ready', localVideo(), 'configured'],
    ['older runtime with weights', localVideo({ runtime: { upgradeAvailable: true, current: false, installed: false } }), 'partly_set_up'],
    ['partial download', localVideo({ cache: { cached: false, status: 'partial' } }), 'partly_set_up'],
    ['fresh', localVideo({ runtime: { installed: false, binaryPresent: false }, cache: { cached: false } }), 'not_set_up'],
    ['unsupported hardware', localVideo({ compatibility: 'unavailable' }), 'unavailable'],
    ['unknown hardware', localVideo({ compatibility: 'unknown' }), 'check_unavailable'],
    ['no compatible model', { mode: 'local', model: null }, 'unavailable'],
    ['unverifiable weights', localVideo({ cache: { cached: null, status: null } }), 'check_unavailable'],
  ])('video: %s', (_label, facts, state) => expect(row('video-gen', facts).state).toBe(state));

  it('treats built-in tools as ready to try, never incomplete', () => {
    for (const id of ['brain', 'notes', 'post', 'github-cos']) expect(row(id, null).state).toBe('ready_to_try');
  });

  it.each([
    [{ source: 'settings', provider: 'none', disabled: true }, 'not_set_up'],
    [{ source: 'legacy', provider: 'lmstudio', endpoint: null, disabled: false }, 'not_set_up'],
    [{ source: 'settings', provider: 'ollama', model: 'nomic', endpoint: 'http://localhost:11434/v1/embeddings', disabled: false }, 'configured'],
  ])('embeddings %o', (facts, state) => expect(row('local-embeddings', facts).state).toBe(state));

  it('distinguishes verified snapshots from asserted external coverage', () => {
    const base = { scheduled: false, status: 'never', lastSuccessfulRun: null, excludeCount: 3, platform: 'darwin', external: null };
    expect(row('recovery-plan', base).state).toBe('not_set_up');
    expect(row('recovery-plan', { ...base, external: { kind: 'none', recordedAt: '2026-12-01T00:00:00.000Z' } }))
      .toMatchObject({ state: 'not_set_up', coverage: { external: null, externalKind: 'none' } });
    const asserted = row('recovery-plan', { ...base, external: { kind: 'time-machine', recordedAt: '2026-12-01T00:00:00.000Z' } });
    expect(asserted).toMatchObject({ state: 'configured', coverage: { portos: 'off', external: 'asserted', externalKind: 'time-machine' } });
    const verified = row('recovery-plan', { ...base, platform: 'win32', scheduled: true, status: 'ok', lastSuccessfulRun: '2026-11-30T00:00:00.000Z' });
    expect(verified).toMatchObject({ state: 'configured', coverage: { portos: 'verified', external: null } });
    expect(row('recovery-plan', { ...base, scheduled: true }).state).toBe('partly_set_up');
    expect(row('recovery-plan', { ...base, scheduled: true, status: 'failed', lastSuccessfulRun: '2026-11-01T00:00:00.000Z' }).state).toBe('partly_set_up');
  });

  it('counts peers and accounts without other permissions', () => {
    expect(row('federation', { peers: 0 }).state).toBe('not_set_up');
    expect(row('federation', { peers: 2 })).toMatchObject({ state: 'configured', detail: '2 peers' });
    expect(row('calendar', { accounts: 1 })).toMatchObject({ state: 'configured', detail: '1 account' });
    expect(row('mortalloom', { enabled: false, found: true }).state).toBe('not_set_up');
  });

  it('never suggests a non-proactive recipe, and keeps a decline', () => {
    const declined = row('voice-avatar', { supported: true, installed: false }, { recipes: { 'voice-avatar': { decision: 'not_interested' } } });
    expect(declined).toMatchObject({ state: 'not_set_up', decision: 'not_interested', suggest: false });
    expect(row('voice-call', voice({ enabled: false, binaries: {}, models: {} })).suggest).toBe(false);
    expect(row('voice-call', voice(), { recipes: { 'voice-avatar': { decision: 'not_interested' } } }).decision).toBeNull();
  });
});

it('keeps classifier and schedule guides discoverable without treating them as configured or proactive', () => {
  const guides = describeRecipes({}, {});
  expect(guides.find(recipe => recipe.id === 'decision-classifiers')).toMatchObject({
    state: 'ready_to_try', suggest: false, route: '/models/decision-classifiers',
  });
  expect(guides.find(recipe => recipe.id === 'scheduled-automation')).toMatchObject({
    state: 'ready_to_try', suggest: false, route: '/cos/schedule',
  });
});

it('offers manual Mind setup when this machine has no recommended local preset', () => {
  expect(row('persistent-mind', { applicable: false, mindConfigured: false })).toMatchObject({
    state: 'ready_to_try', route: '/cos/mind?view=context',
  });
});
