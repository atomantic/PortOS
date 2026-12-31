import { describe, it, expect } from 'vitest';
import {
  allowedMethodsForHarness,
  deriveComposeState,
  deriveSplashBlockerReason,
  filterEnabledHarnesses,
  nextMethodAfterHarnessChange,
  splashKey,
} from './providerComposeModel.js';

const BASE_CATALOG = {
  loading: false,
  error: null,
  bootstraps: [{ slug: 'chatgpt', label: 'ChatGPT wrapper' }],
  methodsFor: (id) => (id === 'claude' ? ['cli', 'tui'] : id === 'codex' ? ['cli'] : id === 'opencode' ? ['tui', 'cli'] : []),
  compatiblePairs: (id) => (id === 'claude' ? [
    { slug: 'splash-8010', label: 'Splash 8010', plan: 'local', enabled: true },
    { slug: 'ollama', label: 'Ollama', plan: 'local', enabled: true },
    { slug: 'anthropic', label: 'Anthropic', plan: 'paid', enabled: true, credentialVia: 'bootstrap' },
    { slug: 'disabled-svc', label: 'Disabled', plan: 'paid', enabled: false },
  ] : []),
  modelsFor: (slug) => (slug === 'anthropic' ? ['claude-sonnet', { id: 'claude-opus', name: 'Alpha Opus' }] : []),
  effortLevelsFor: () => ['low', 'high'],
};

const BASE_HARNESSES = [
  { id: 'claude', label: 'Claude Code', modes: ['cli', 'tui'], enabled: true },
  { id: 'codex', label: 'Codex', modes: ['cli'], enabled: true },
  { id: 'disabled', label: 'Disabled', modes: ['cli', 'tui'], enabled: false },
];

describe('providerComposeModel', () => {
  it('filters enabled harnesses and restricts them by allowedMethods', () => {
    expect(filterEnabledHarnesses(BASE_HARNESSES).map((h) => h.id)).toEqual(['claude', 'codex']);
    expect(filterEnabledHarnesses(BASE_HARNESSES, ['tui']).map((h) => h.id)).toEqual(['claude']);
    expect(filterEnabledHarnesses(null, ['cli'])).toEqual([]);
  });

  it('filters methods for a harness consistently with allowedMethods', () => {
    expect(allowedMethodsForHarness(BASE_CATALOG, '', ['tui'])).toEqual([]);
    expect(allowedMethodsForHarness(BASE_CATALOG, 'claude')).toEqual(['cli', 'tui']);
    expect(allowedMethodsForHarness(BASE_CATALOG, 'claude', ['tui'])).toEqual(['tui']);
    expect(allowedMethodsForHarness(BASE_CATALOG, 'codex', ['tui'])).toEqual([]);
  });

  it('selects the next method on harness change while respecting allowedMethods and never returning undefined', () => {
    expect(nextMethodAfterHarnessChange({
      catalog: BASE_CATALOG, harnessId: 'claude', currentMethod: 'cli', retainSplash: false, allowedMethods: ['tui'],
    })).toBe('');

    expect(nextMethodAfterHarnessChange({
      catalog: BASE_CATALOG, harnessId: 'claude', currentMethod: 'cli', retainSplash: true, allowedMethods: ['tui'],
    })).toBe('tui');

    expect(nextMethodAfterHarnessChange({
      catalog: BASE_CATALOG, harnessId: 'codex', currentMethod: 'tui', retainSplash: true, allowedMethods: ['tui'],
    })).toBe('');

    expect(nextMethodAfterHarnessChange({
      catalog: BASE_CATALOG, harnessId: 'opencode', currentMethod: 'both', retainSplash: true,
    })).toBe('both');

    expect(nextMethodAfterHarnessChange({
      catalog: BASE_CATALOG, harnessId: 'opencode', currentMethod: 'both', retainSplash: true, allowedMethods: ['tui'],
    })).toBe('tui');
  });

  it('derives Splash blocker reasons for operations, missing runtime, missing target, and unavailable targets', () => {
    expect(deriveSplashBlockerReason({
      splashChoice: false, instances: {}, target: null, validTarget: false,
    })).toBeNull();
    expect(deriveSplashBlockerReason({
      splashChoice: true, instances: { loading: true }, target: null, validTarget: false,
    })).toBeNull();
    expect(deriveSplashBlockerReason({
      splashChoice: true, instances: { error: new Error('boom') }, target: null, validTarget: false,
    })).toBeNull();
    expect(deriveSplashBlockerReason({
      splashChoice: true, instances: { data: {} }, target: { port: 8010 }, validTarget: true,
    })).toBeNull();

    expect(deriveSplashBlockerReason({
      splashChoice: true,
      instances: { data: { operation: { action: 'prepare', message: 'downloading' } } },
      target: null,
      validTarget: false,
    })).toBe('A Splash prepare operation is in progress (downloading). Wait for it to finish before continuing.');

    expect(deriveSplashBlockerReason({
      splashChoice: true,
      instances: { data: { operation: {} } },
      target: null,
      validTarget: false,
    })).toBe('A Splash runtime operation is in progress. Wait for it to finish before continuing.');

    expect(deriveSplashBlockerReason({
      splashChoice: true, instances: { data: { supported: false, installed: false } }, target: null, validTarget: false,
    })).toBe('Splash is not supported on this machine.');

    expect(deriveSplashBlockerReason({
      splashChoice: true, instances: { data: { supported: true, installed: false } }, target: null, validTarget: false,
    })).toBe('Install the Splash runtime before using a Splash instance.');

    expect(deriveSplashBlockerReason({
      splashChoice: true, instances: { data: { supported: true, installed: true } }, target: null, validTarget: false,
    })).toBe('This Splash instance is no longer configured or its model changed. Select another instance.');

    expect(deriveSplashBlockerReason({
      splashChoice: true,
      instances: { data: { supported: true, installed: true } },
      target: { unavailable: true, unavailableReason: 'Port 8010 is busy.' },
      validTarget: false,
    })).toBe('Port 8010 is busy.');

    expect(deriveSplashBlockerReason({
      splashChoice: true,
      instances: { data: { supported: true, installed: true } },
      target: { unavailable: true },
      validTarget: false,
    })).toBe('This Splash instance is currently unavailable.');
  });

  it('derives compose state for standard services, grouping local vs other and enforcing bootstrap/model rules', () => {
    const instances = {
      loading: false,
      error: null,
      data: {
        supported: true,
        installed: true,
        slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
      },
    };
    const state = deriveComposeState({
      catalog: BASE_CATALOG,
      harnesses: BASE_HARNESSES,
      harnessId: 'claude',
      method: 'both',
      serviceSlug: 'anthropic',
      model: 'claude-opus',
      bootstrapSlug: '',
      allowedMethods: undefined,
      useOnce: false,
      instances,
    });

    expect(state.localServices.map((s) => s.slug)).toEqual(['ollama']);
    expect(state.otherServices.map((s) => s.slug)).toEqual(['anthropic']);
    expect(state.models.map((m) => (typeof m === 'string' ? m : m.id))).toEqual(['claude-opus', 'claude-sonnet']);
    expect(state.mode).toBe('cli');
    expect(state.paired).toBe(true);
    expect(state.bootstrapEligible).toBe(true);
    expect(state.bootstrapRequired).toBe(true);
    expect(state.compositeId).toBe('claude.cli@anthropic');
    expect(state.validModel).toBe(true);
    expect(state.canCompose).toBe(false);
    expect(state.defaultName).toBe('Claude Code · Anthropic');

    const withBootstrap = deriveComposeState({
      catalog: BASE_CATALOG,
      harnesses: BASE_HARNESSES,
      harnessId: 'claude',
      method: 'cli',
      serviceSlug: 'anthropic',
      model: 'claude-opus',
      bootstrapSlug: 'chatgpt',
      allowedMethods: undefined,
      useOnce: true,
      instances,
    });
    expect(withBootstrap.compositeId).toBe('claude.cli@anthropic+chatgpt');
    expect(withBootstrap.canCompose).toBe(true);
  });

  it('derives compose state for a valid Splash target', () => {
    const instances = {
      loading: false,
      error: null,
      data: {
        supported: true,
        installed: true,
        slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
      },
    };
    const state = deriveComposeState({
      catalog: BASE_CATALOG,
      harnesses: BASE_HARNESSES,
      harnessId: 'claude',
      method: 'cli',
      serviceSlug: splashKey(8010, 'qwen4-35b-a3b'),
      model: '',
      bootstrapSlug: '',
      allowedMethods: undefined,
      useOnce: true,
      instances,
    });

    expect(state.splashChoice).toBe(true);
    expect(state.target?.port).toBe(8010);
    expect(state.chosenModel).toBe('qwen4-35b-a3b');
    expect(state.resolvedServiceSlug).toBe('splash-8010');
    expect(state.compositeId).toBe('claude.cli@splash-8010');
    expect(state.validTarget).toBe(true);
    expect(state.splashBlockerReason).toBeNull();
    expect(state.canCompose).toBe(true);
    expect(state.defaultName).toBe('Writing · Claude Code');
  });
});
