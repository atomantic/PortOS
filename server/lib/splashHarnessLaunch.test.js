import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCliChildEnv, composeProviderEnv } from './cliChildEnv.js';
import { splashHarnessTarget } from './provider/splashHarnessContext.js';
import { resolveSplashHarnessContext } from './splashHarnessLaunch.js';
import { SPLASH_COMPANION_MODEL, SPLASH_COMPANION_ORIGIN, SPLASH_ORIGIN } from './splashRuntime.js';

const MODEL = 'inkling2-mini';
const QWEN = 'qwen4-35b-a3b';
const CONTEXT = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';
const claude = {
  type: 'cli', command: 'claude', splashBacked: true, defaultModel: MODEL,
  envVars: { ANTHROPIC_BASE_URL: SPLASH_ORIGIN, [CONTEXT]: '65536' },
};
const opencode = {
  type: 'tui', command: 'opencode', splashBacked: true, defaultModel: `splash/${MODEL}`,
  envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { splash: { options: { baseURL: `${SPLASH_ORIGIN}/v1` } } } }) },
};
const composeRuntimeProviderEnv = async ({ provider }) => composeProviderEnv({ provider: await resolveSplashHarnessContext(provider) });
const listing = (tokens) => Response.json({ data: [{ id: MODEL, owned_by: 'splash', max_model_len: tokens }] });

afterEach(() => vi.unstubAllGlobals());

describe('Splash launch context', () => {
  it('resolves live again for the next launch without persisting or copying a pin', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(listing(262144)).mockResolvedValueOnce(listing(1000000));
    vi.stubGlobal('fetch', fetch);
    expect((await composeRuntimeProviderEnv({ provider: claude }))[CONTEXT]).toBe('262144');
    expect((buildCliChildEnv({ provider: await resolveSplashHarnessContext(claude), baseEnv: {} }))[CONTEXT]).toBe('1000000');
    expect(claude.envVars[CONTEXT]).toBe('65536');
    expect(fetch).toHaveBeenCalledWith(`${SPLASH_ORIGIN}/v1/models`, expect.objectContaining({ redirect: 'error' }));
  });

  it('hands the observed size to OpenCode without dropping its output allowance', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(listing(524288)));
    const env = await composeRuntimeProviderEnv({ provider: opencode });
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.splash.models[MODEL].limit)
      .toMatchObject({ context: 524288, output: 32768 });
  });

  it('reads the selected OpenCode model’s legacy pin', () => {
    const config = JSON.parse(opencode.envVars.OPENCODE_CONFIG_CONTENT);
    config.provider.splash.models = {
      [MODEL]: { limit: { context: 65536 } },
      [QWEN]: { limit: { context: 131072 } },
    };
    const provider = { ...opencode, envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } };
    expect(splashHarnessTarget(provider, `splash/${QWEN}`)).toEqual({ kind: 'opencode', model: QWEN, legacy: 131072 });
  });

  it('applies only the selected reviewed model’s served window and preserves output limits', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Response.json({ data: [
      { id: MODEL, owned_by: 'splash', max_model_len: 1000000 },
      { id: QWEN, owned_by: 'other', max_model_len: 524288 },
      { id: QWEN, owned_by: 'splash', context_length: 262144 },
    ] })));
    const model = `splash/${QWEN}`;
    const provider = await resolveSplashHarnessContext(opencode, model);
    expect(provider.harnessContext).toEqual({ model: QWEN, tokens: 262144 });
    const { OPENCODE_CONFIG_CONTENT } = composeProviderEnv({ provider, model });
    const { models } = JSON.parse(OPENCODE_CONFIG_CONTENT).provider.splash;
    expect(models[QWEN].limit).toEqual({ context: 262144, output: 32768 });
    expect(models[MODEL].limit).toEqual({ context: 65536, output: 16384 });

    const claudeProvider = await resolveSplashHarnessContext(claude, QWEN);
    const env = composeProviderEnv({ provider: claudeProvider, model: QWEN, splashClaudeMaxTokens: 2048 });
    expect(env[CONTEXT]).toBe('262144');
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('2048');
  });

  it('uses the companion origin for Glimmer and keeps an explicit pin without querying either port', async () => {
    const { providers } = JSON.parse(readFileSync(new URL('../../data.reference/providers.json', import.meta.url), 'utf8'));
    const pinned = providers['opencode-splash-glimmer-companion-tui'];
    const provider = { ...pinned, harnessContext: { followRuntime: true } };
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: [
      { id: SPLASH_COMPANION_MODEL, owned_by: 'splash', context_length: 65536 },
    ] }));
    vi.stubGlobal('fetch', fetch);
    const env = await composeRuntimeProviderEnv({ provider: pinned });
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.splash;
    expect(config.options.baseURL).toBe(`${SPLASH_COMPANION_ORIGIN}/v1`);
    expect(config.models[SPLASH_COMPANION_MODEL].limit.context).toBe(131072);
    expect(fetch).not.toHaveBeenCalled();
    expect(await resolveSplashHarnessContext(provider, MODEL)).toBe(provider);
    expect((await resolveSplashHarnessContext(provider)).harnessContext).toMatchObject({ tokens: 65536 });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${SPLASH_COMPANION_ORIGIN}/v1/models`, expect.objectContaining({ redirect: 'error' }));
    fetch.mockRejectedValue(new Error('offline'));
    expect((await resolveSplashHarnessContext(provider)).harnessContext).toMatchObject({ tokens: 131072 });
  });

  it('uses the fallback when Splash only reports a different model', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(listing(262144)));
    const provider = await resolveSplashHarnessContext(opencode, QWEN);
    expect(provider.harnessContext).toEqual({ tokens: 65536, model: QWEN });
  });

  it('preserves explicit and older custom pins and never probes an edited endpoint', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await composeRuntimeProviderEnv({ provider: { ...claude, harnessContext: { tokens: 32768 } } }))[CONTEXT]).toBe('32768');
    const custom = { ...claude, envVars: { ...claude.envVars, [CONTEXT]: '131072' } };
    expect((await composeRuntimeProviderEnv({ provider: custom }))[CONTEXT]).toBe('131072');
    const remote = { ...claude, envVars: { ...claude.envVars, ANTHROPIC_BASE_URL: 'http://example.invalid:8001' } };
    expect((await composeRuntimeProviderEnv({ provider: remote }))[CONTEXT]).toBe('65536');
    expect(await resolveSplashHarnessContext(remote, QWEN)).toBe(remote);
    expect(await resolveSplashHarnessContext(claude, 'custom-model')).toBe(claude);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the fallback instead of an old custom pin if follow is selected and Splash cannot report a limit', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const provider = { ...claude, harnessContext: { followRuntime: true }, envVars: { ...claude.envVars, [CONTEXT]: '131072' } };
    expect((await composeRuntimeProviderEnv({ provider }))[CONTEXT]).toBe('65536');
  });
});

it('reads the context from the selected additional Splash instance port', async () => {
  const read = vi.fn(async () => 262144);
  const custom = { ...claude, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010' }, harnessContext: { followRuntime: true } };
  expect(await resolveSplashHarnessContext(custom, QWEN, read)).toMatchObject({ harnessContext: { tokens: 262144 } });
  expect(read).toHaveBeenCalledExactlyOnceWith(QWEN, 'http://127.0.0.1:8010');
});

it('follows an imported GGUF id on its additional instance without inheriting the primary context', async () => {
  const model = `local-gguf-${'a'.repeat(64)}`;
  const read = vi.fn(async () => 131072);
  const provider = { ...claude, defaultModel: model, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010' }, harnessContext: { followRuntime: true } };
  expect(await resolveSplashHarnessContext(provider, model, read)).toMatchObject({ harnessContext: { tokens: 131072 } });
  expect(read).toHaveBeenCalledExactlyOnceWith(model, 'http://127.0.0.1:8010');
});
