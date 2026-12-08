import { describe, expect, it } from 'vitest';
import { ENGINES } from '../../services/pipeline/musicGen.js';
import { ASSESSABLE_RUNTIMES } from '../localProviderRuntime.js';
import { SERVICE_DEFINITIONS } from '../serviceDefinitions.js';
import {
  CREATIVE_PROVIDER_POLICY_DEFAULT,
  LOCAL_MUSIC_ENGINE_IDS,
  PAID_MUSIC_ENGINE_IDS,
  assertCreativeProviderAllowed,
  classifyCreativeProvider,
  classifyLlmProvider,
  classifyMediaBackend,
  classifyMusicEngine,
  creativeProviderCatalog,
  resolveCreativeProviderPolicy,
} from './providerPolicy.js';

describe('creative provider policy', () => {
  it('defaults to local-free and lets a run override the stored setting', () => {
    expect(CREATIVE_PROVIDER_POLICY_DEFAULT).toBe('local-free');
    expect(resolveCreativeProviderPolicy({})).toBe('local-free');
    expect(resolveCreativeProviderPolicy({ stored: 'allow-paid' })).toBe('allow-paid');
    expect(resolveCreativeProviderPolicy({ override: 'allow-paid', stored: 'local-free' })).toBe('allow-paid');
    expect(resolveCreativeProviderPolicy({ override: '', stored: 'allow-paid' })).toBe('allow-paid');
    expect(() => resolveCreativeProviderPolicy({ override: 'metered' })).toThrow(/local-free or allow-paid/);
  });

  it('treats plan and local services as local-free and metered APIs as paid', () => {
    expect(classifyLlmProvider({ id: 'codex', type: 'cli', command: 'codex' })).toBe('local-free');
    expect(classifyLlmProvider({ id: 'grok-cli', type: 'cli', command: 'grok' })).toBe('local-free');
    expect(classifyLlmProvider({ id: 'claude-code', type: 'cli', command: 'claude' })).toBe('local-free');
    expect(classifyLlmProvider({ id: 'ollama', type: 'api', endpoint: 'http://127.0.0.1:11434/v1' })).toBe('local-free');
    expect(classifyLlmProvider({ id: 'grok', type: 'api', endpoint: 'https://api.x.ai/v1' })).toBe('paid');
    expect(classifyLlmProvider({ id: 'openrouter', type: 'api', endpoint: 'https://openrouter.ai/api/v1' })).toBe('paid');
    expect(classifyLlmProvider({ id: 'opencode-openrouter', type: 'cli', command: 'opencode', gatewayBacked: 'openrouter' })).toBe('paid');
    expect(classifyLlmProvider({ id: 'claude-code-bedrock', type: 'cli', command: 'claude', envVars: { CLAUDE_CODE_USE_BEDROCK: '1' } })).toBe('paid');
    expect(classifyLlmProvider({ id: 'paid-local', type: 'api', endpoint: 'http://127.0.0.1:9/v1', servicePlan: 'paid' })).toBe('paid');
    expect(classifyLlmProvider({ id: 'nim', type: 'api', endpoint: 'https://integrate.api.nvidia.com/v1', servicePlan: 'free' })).toBe('local-free');

    expect(classifyMediaBackend('local')).toBe('local-free');
    expect(classifyMediaBackend('codex')).toBe('local-free');
    expect(classifyMediaBackend('grok')).toBe('local-free');
    expect(classifyMediaBackend('fal')).toBe('paid');
    expect(classifyMediaBackend('higgsfield')).toBe('paid');
    expect(classifyMediaBackend('runway')).toBe('paid');
    expect(classifyMediaBackend('not-a-backend')).toBe('paid');

    expect(classifyMusicEngine('acestep')).toBe('local-free');
    expect(classifyMusicEngine('gemini-web')).toBe('local-free');
    expect(classifyMusicEngine('suno')).toBe('paid');
    expect(classifyMusicEngine('mystery-engine')).toBe('paid');
  });

  it('classifies every shipped music engine and local runtime', () => {
    expect(new Set(LOCAL_MUSIC_ENGINE_IDS)).toEqual(new Set(Object.keys(ENGINES)));
    expect(PAID_MUSIC_ENGINE_IDS).toEqual(['suno']);
    for (const id of ASSESSABLE_RUNTIMES) {
      expect(classifyCreativeProvider({ kind: 'runtime', id }), id).toBe('local-free');
    }
    const services = creativeProviderCatalog().services;
    expect(services.find((row) => row.id === 'codex-subscription').class).toBe('local-free');
    expect(services.find((row) => row.id === 'grok-build').class).toBe('local-free');
    expect(services.find((row) => row.id === 'xai').class).toBe('paid');
    expect(services.find((row) => row.id === 'fal' || row.id === 'openrouter').class).toBe('paid');
    expect(services).toHaveLength(SERVICE_DEFINITIONS.length);
  });

  it('refuses a paid provider under local-free and allows it when the run opts in', () => {
    expect(() => assertCreativeProviderAllowed({ kind: 'media', id: 'fal' }, 'local-free')).toThrow(/paid provider/);
    expect(assertCreativeProviderAllowed({ kind: 'media', id: 'fal' }, 'allow-paid')).toEqual({ policy: 'allow-paid', class: 'paid' });
    expect(assertCreativeProviderAllowed({ kind: 'llm', provider: { id: 'codex', type: 'cli', command: 'codex' } }, 'local-free').class).toBe('local-free');
  });
});
