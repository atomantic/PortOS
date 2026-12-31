import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildCliChildEnv } from './cliChildEnv.js';
import { localRuntimeForProvider } from './localProviderRuntime.js';
import { providerConnectionProfile } from './provider/providerConnections.js';
import { prefixOpencodeModel } from './provider/providerModels.js';
import { materializeRoute, routeDescribesService } from './provider/providerRouteRecipes.js';
import { collapseSplashModelAliases, SPLASH_CONTEXT, SPLASH_MODEL, SPLASH_MODELS, SPLASH_ORIGIN, splashClaudeEnvVars, splashPresetTargets, splashServiceSlug } from './splashRuntime.js';

const reference = JSON.parse(readFileSync(new URL('../../data.reference/providers.json', import.meta.url), 'utf8')).providers;
const instance = {
  definitionId: 'splash',
  transports: { openai: { baseUrl: `${SPLASH_ORIGIN}/v1` }, anthropic: { baseUrl: SPLASH_ORIGIN } },
  credentials: { apiKey: 'local-only' },
};

it('materializes both coding harnesses against their own protocol on the same Splash service', () => {
  for (const harness of ['opencode', 'claude']) {
    const route = materializeRoute({ harness, method: 'cli', serviceInstance: instance, selection: { model: SPLASH_MODEL } });
    expect(route.splashBacked).toBe(true);
    expect(route.harnessContext).toEqual({ followRuntime: true });
    if (harness === 'claude') {
      expect(route.envVars).toMatchObject(splashClaudeEnvVars(SPLASH_MODEL));
    }
    expect(routeDescribesService(providerConnectionProfile(route), instance)).toBe(true);
    expect(localRuntimeForProvider(route)).toMatchObject({
      kind: 'splash', endpoint: `${SPLASH_ORIGIN}/v1`, manageUrl: '/models/llms-runtimes/splash',
    });
  }
});

it('declares the exact OpenCode request and side model locally and keeps reasoning_content in tool-loop history', () => {
  const provider = reference['opencode-splash'];
  const env = buildCliChildEnv({ provider, model: SPLASH_MODEL, baseEnv: { OPENAI_API_KEY: 'ambient-test' } });
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  expect(prefixOpencodeModel(provider, SPLASH_MODEL)).toBe(`splash/${SPLASH_MODEL}`);
  expect(config.small_model).toBe(`splash/${SPLASH_MODEL}`);
  expect(config.provider.splash.options).toEqual({ baseURL: `${SPLASH_ORIGIN}/v1` });
  expect(config.provider.splash.models[SPLASH_MODEL]).toMatchObject({
    reasoning: true, interleaved: { field: 'reasoning_content' }, tool_call: true,
    limit: { context: SPLASH_CONTEXT, output: 16384 },
  });
  expect(env.OPENAI_API_KEY).toBeUndefined();
});

it('uses the Anthropic protocol root without forwarding ambient cloud credentials', () => {
  const env = buildCliChildEnv({
    provider: reference['claude-splash'], model: SPLASH_MODEL,
    baseEnv: { ANTHROPIC_BASE_URL: 'https://example.com', ANTHROPIC_API_KEY: 'ambient-test', CLAUDE_CODE_USE_BEDROCK: '1' },
  });
  expect(env.ANTHROPIC_BASE_URL).toBe(SPLASH_ORIGIN);
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('splash');
  expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe(SPLASH_MODEL);
  expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
  expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(SPLASH_CONTEXT));
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
});

it('collapses the repo alias of every reviewed model, keeping a selected alias', () => {
  for (const { id, repo } of SPLASH_MODELS) {
    expect(collapseSplashModelAliases([{ id: repo }, { id }]).map((m) => m.id)).toEqual([id]);
    expect(collapseSplashModelAliases([id, repo], repo)).toEqual([repo]);
  }
  expect(collapseSplashModelAliases([{ id: SPLASH_MODELS[1].repo }]).map((m) => m.id)).toEqual([SPLASH_MODELS[1].repo]);
});

it('points every Claude model slot at the chosen Splash model, not the preset default', () => {
  const provider = reference['claude-splash'];
  const env = buildCliChildEnv({ provider, model: 'qwen4-35b-a3b', baseEnv: {} });
  for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']) {
    expect(env[key]).toBe('qwen4-35b-a3b');
  }
  expect(buildCliChildEnv({ provider: { ...provider, defaultModel: 'qwen4-35b-a3b' }, baseEnv: {} }).ANTHROPIC_MODEL).toBe('qwen4-35b-a3b');
});

it('builds stable Splash service slugs and specific unavailable reasons for blocked targets', () => {
  expect(splashServiceSlug(8001)).toBe('splash-8001');
  expect(splashServiceSlug(8004)).toBe('splash-8004');
  expect(splashServiceSlug(8010)).toBe('splash-8010');

  const targets = splashPresetTargets({
    supported: true,
    installed: true,
    primaryModel: 'inkling2-mini',
    companionSupported: true,
    slots: [
      { name: 'Missing GGUF', port: 8010, model: `local-gguf-${'a'.repeat(64)}`, localModelAvailable: false, state: 'stopped' },
      { name: 'Booting', port: 8011, model: 'qwen4-35b-a3b', state: 'starting' },
      { name: 'Busy Port', port: 8012, model: 'qwen4-35b-a3b', state: 'port-in-use' },
      { name: 'External', port: 8013, model: 'qwen4-35b-a3b', state: 'external' },
      { name: 'Mismatched', port: 8014, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'other-model' },
    ],
  });
  const byPort = Object.fromEntries(targets.map((t) => [t.port, t]));
  expect(byPort[8001]).toMatchObject({ slug: 'splash-8001', unavailable: false, unavailableReason: null });
  expect(byPort[8004]).toMatchObject({ slug: 'splash-8004', unavailable: false, unavailableReason: null });
  expect(byPort[8010]).toMatchObject({ slug: 'splash-8010', unavailable: true });
  expect(byPort[8010].unavailableReason).toMatch(/local GGUF model/i);
  expect(byPort[8011].unavailableReason).toMatch(/starting/i);
  expect(byPort[8012].unavailableReason).toMatch(/already in use/i);
  expect(byPort[8013].unavailableReason).toMatch(/external server/i);
  expect(byPort[8014].unavailableReason).toMatch(/other-model/);
});

