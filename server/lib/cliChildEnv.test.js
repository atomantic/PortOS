import { describe, it, expect, vi } from 'vitest';
import { posixPath } from './testHelper.js';

import { buildCliChildEnv, buildPublicReviewActionsCliEnv, buildPublicReviewCliEnv, composeProviderEnv } from './cliChildEnv.js';
import { PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE, PUBLIC_REVIEW_EXECUTION_PROFILE } from './agent/agentExecutionProfiles.js';
import { cliProviderAuthDescriptor } from './processEnv.js';
import { supportsPublicReviewProvider } from './provider/providerVendors.js';
import { AGENT_GUARD_BIN } from './agentGuard/index.js';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeChildProcessEnv } from './processEnv.js';
// Read, not `import … with { type: 'json' }` — the repo avoids JSON import
// attributes (see promptSystemStages.js).
const SHIPPED_PROVIDERS = JSON.parse(readFileSync(new URL('../../data.reference/providers.json', import.meta.url), 'utf8'));

// An OpenCode provider that IS ollama-backed — the only shape for which
// buildOpencodeEnvVars returns anything. Everyone else gets `{}`, which is why
// the OpenCode layer is invisible at the other call sites.
const OLLAMA_OPENCODE = {
  command: 'opencode',
  ollamaBacked: true,
  models: ['qwen2.5:7b'],
  defaultModel: 'qwen2.5:7b',
  envVars: { OPENCODE_CONFIG_CONTENT: '{"permission":"deny"}', API_KEY: 'from-provider' },
};

const declaredModels = (env) => Object.keys(JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.ollama.models);
const declaredMtplxModels = (env) => Object.keys(JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.mtplx.models);

const expectedCompilerCache = (cwd = process.cwd()) => process.platform === 'win32'
  ? { TORCHINDUCTOR_CACHE_DIR: join(resolve(cwd), '.cache', 'torchinductor') } : {};

describe('buildCliChildEnv — layering', () => {
  it('forwards the hosted Claude auto-compact pin to both CLI and TUI launches without changing their context cap', () => {
    const key = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
    for (const type of ['cli', 'tui']) {
      const provider = { command: 'claude', type, envVars: { [key]: '1000000' } };
      const delta = composeProviderEnv({ provider });
      const env = buildCliChildEnv({ baseEnv: {}, provider });
      expect(delta[key]).toBe('1000000');
      expect(env[key]).toBe('1000000');
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
      expect(buildCliChildEnv({ baseEnv: {}, provider: { ...provider, envVars: {} } })[key]).toBeUndefined();
    }
  });

  it('layers baseEnv < before < provider.envVars < extra', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/base/bin', HOME: '/home/example' },
      before: { HOME: '/before', TZ: 'before', XDG_CONFIG_HOME: '/before-config' },
      provider: { envVars: { HOME: '/provider', TZ: 'provider', ANTHROPIC_BASE_URL: 'https://provider.example' } },
      extra: { TZ: 'extra', LANG: 'extra' },
    });
    expect(env.HOME).toBe('/provider');
    expect(env.TZ).toBe('extra');
    expect(env.LANG).toBe('extra');
    // Every layer still contributes its own non-conflicting keys.
    expect(env.PATH).toBe('/base/bin');
    expect(env.XDG_CONFIG_HOME).toBe('/before-config');
    expect(env.ANTHROPIC_BASE_URL).toBe('https://provider.example');
  });

  // The `before` slot exists specifically so agentCliSpawning's forgeTokenEnv
  // can be overridden by an explicit provider credential. Collapsing it into
  // `extra` would silently flip which GH_TOKEN the agent's `gh pr create` uses.
  it('lets provider.envVars beat `before` but lose to `extra`', () => {
    const env = buildCliChildEnv({
      baseEnv: {},
      before: { GH_TOKEN: 'repo-owner-pinned' },
      provider: { envVars: { GH_TOKEN: 'provider-explicit', TERM: 'dumb' } },
      extra: { TERM: 'xterm-256color' },
    });
    expect(env.GH_TOKEN).toBe('provider-explicit');
    expect(env.TERM).toBe('xterm-256color');
  });

  it('points the shipped Codex Ollama preset at IPv4 loopback in direct and delegated launches', () => {
    const provider = SHIPPED_PROVIDERS.providers['codex-ollama'];
    const options = { provider };
    const expected = 'http://127.0.0.1:11434/v1';
    expect(buildCliChildEnv({ baseEnv: {}, ...options }).CODEX_OSS_BASE_URL).toBe(expected);
    expect(composeProviderEnv(options).CODEX_OSS_BASE_URL).toBe(expected);
    expect(buildCliChildEnv({
      baseEnv: {}, ...options, safetyProfile: PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE,
    }).CODEX_OSS_BASE_URL).toBe(expected);
  });

  it('uses a customized Codex Ollama endpoint and preserves explicit OSS routing', () => {
    const provider = { ...SHIPPED_PROVIDERS.providers['codex-ollama'], endpoint: 'http://example.com:11435/proxy/v1' };
    expect(composeProviderEnv({ provider }).CODEX_OSS_BASE_URL).toBe(provider.endpoint);

    const pinned = { ...provider, envVars: { CODEX_OSS_BASE_URL: 'http://example.com:11436/v1' } };
    expect(composeProviderEnv({ provider: pinned }).CODEX_OSS_BASE_URL).toBe(pinned.envVars.CODEX_OSS_BASE_URL);
    const before = { CODEX_OSS_PORT: '11437' };
    expect(composeProviderEnv({ provider, before })).toMatchObject(before);
    expect(composeProviderEnv({ provider, before })).not.toHaveProperty('CODEX_OSS_BASE_URL');
    expect(composeProviderEnv({
      provider: { ...provider, args: ['--oss', '--local-provider', 'lmstudio'] },
    })).not.toHaveProperty('CODEX_OSS_BASE_URL');
    expect(composeProviderEnv({
      provider: { ...provider, args: ['--oss', '--local-provider=ollama'] },
    }).CODEX_OSS_BASE_URL).toBe(provider.endpoint);

    expect(composeProviderEnv({ provider: SHIPPED_PROVIDERS.providers['codex-lmstudio'] })).not.toHaveProperty('CODEX_OSS_BASE_URL');
    expect(composeProviderEnv({ provider: SHIPPED_PROVIDERS.providers.codex })).not.toHaveProperty('CODEX_OSS_BASE_URL');
  });

  it.each(['https://example.com/v1', 'http://127.0.0.1:11435/v1', 'http://example-token@127.0.0.1:11434/v1'])(
    'withholds a custom Codex Ollama override from public review (%s)', (endpoint) => {
      expect(buildPublicReviewActionsCliEnv({ CODEX_OSS_BASE_URL: endpoint })).not.toHaveProperty('CODEX_OSS_BASE_URL');
    },
  );

  // The OpenCode map is built FROM provider.envVars.OPENCODE_CONFIG_CONTENT, so
  // it must land after it — otherwise the static value the map was derived from
  // wins and `--model ollama/<id>` is rejected again (#2190).
  it('overrides the provider static OPENCODE_CONFIG_CONTENT with the declared-models map', () => {
    const env = buildCliChildEnv({ baseEnv: {}, provider: OLLAMA_OPENCODE, model: 'llama3.1:8b' });
    expect(declaredModels(env).sort()).toEqual(['llama3.1:8b', 'qwen2.5:7b']);
    // Non-conflicting provider vars survive.
    expect(env.API_KEY).toBe('from-provider');
    // The stored base is merged, not clobbered — the string shorthand expands
    // so the unattended interactive-gate denials can ride alongside it.
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission['*']).toBe('deny');
  });

  it('declares the MTPLX models map for a marked OpenCode provider', () => {
    const env = buildCliChildEnv({
      baseEnv: {},
      provider: { command: 'opencode', mtplxBacked: true, models: ['mtplx'], envVars: {} },
      model: 'mtplx',
    });
    expect(declaredMtplxModels(env)).toEqual(['mtplx']);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.mtplx.options.baseURL).toBe('http://127.0.0.1:8000/v1');
  });

  it('is a no-op OpenCode layer for a non-OpenCode provider', () => {
    const env = buildCliChildEnv({ baseEnv: {}, provider: { command: 'claude', envVars: { A: '1' } }, model: 'opus' });
    expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(env.A).toBe('1');
  });

  it('tolerates an absent provider / before / extra', () => {
    expect(buildCliChildEnv({ baseEnv: { PATH: '/usr/bin' }, provider: null, before: null, extra: null })).toEqual({ PATH: '/usr/bin', ...expectedCompilerCache() });
  });

  it('filters unrelated inherited app variables before applying explicit overlays', () => {
    const env = buildCliChildEnv({
      baseEnv: {
        PATH: '/usr/bin',
        GH_TOKEN: 'ambient-owner-token',
        PRIVATE_APP_AUTH_KEYS: 'must-not-forward',
      },
      before: { GH_TOKEN: 'owner-token' },
      provider: { envVars: { PRIVATE_PROVIDER_TOKEN: 'explicit-provider-token' } },
    });
    expect(env.PRIVATE_APP_AUTH_KEYS).toBeUndefined();
    expect(env.GH_TOKEN).toBe('owner-token');
    expect(env.PRIVATE_PROVIDER_TOKEN).toBe('explicit-provider-token');
  });

  it.each([
    ['a namespaced Bedrock override', {}, 'amazon-bedrock/example', undefined, 'ambient'],
    ['a Bedrock provider pin', { args: ['--provider', 'amazon-bedrock'] }, 'example', undefined, 'ambient'],
    ['an explicit credential override', { envVars: { AWS_BEARER_TOKEN_BEDROCK: 'configured' } }, 'amazon-bedrock/example', undefined, 'configured'],
    ['a different selected model', { defaultModel: 'amazon-bedrock/example' }, 'openai/example', undefined, undefined],
    ['a different baked model', { args: ['--model', 'openai/example'] }, 'amazon-bedrock/example', undefined, undefined],
    ['a custom endpoint', { endpoint: 'https://example.com/v1' }, 'amazon-bedrock/example', undefined, undefined],
    ['a public-review launch', {}, 'amazon-bedrock/example', PUBLIC_REVIEW_EXECUTION_PROFILE, undefined],
  ])('scopes ambient Bedrock auth for %s', (_label, settings, model, safetyProfile, expected) => {
    const env = buildCliChildEnv({
      baseEnv: { AWS_BEARER_TOKEN_BEDROCK: 'ambient', AWS_UNRELATED_KEY: 'drop' },
      provider: { command: 'pi', ...settings },
      model,
      safetyProfile,
    });
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBe(expected);
    expect(env.AWS_UNRELATED_KEY).toBeUndefined();
  });

  it('defaults baseEnv to process.env', () => {
    expect(buildCliChildEnv().PATH).toBe(process.env.PATH);
  });

  it('copies rather than mutating the caller env', () => {
    const baseEnv = { A: '1' };
    const env = buildCliChildEnv({ baseEnv, extra: { B: '2' } });
    expect(baseEnv).toEqual({ A: '1' });
    expect(env).not.toBe(baseEnv);
  });
});

describe('buildCliChildEnv — public-review profile', () => {
  it('keeps runtime essentials but strips forge, cloud, SSH, and provider credentials', () => {
    const source = {
      PATH: '/usr/bin',
      HOME: '/home/example',
      LC_ALL: 'C',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
      ANTHROPIC_AUTH_TOKEN: 'local-only',
      GH_TOKEN: 'forge-secret',
      GITHUB_TOKEN: 'forge-secret-2',
      AWS_SECRET_ACCESS_KEY: 'cloud-secret',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      OPENAI_API_KEY: 'provider-secret',
      OPENCODE_CONFIG_CONTENT: '{"mcp":"unexpected"}',
      PRIVATE_APP_SETTING: 'must-not-forward',
    };

    const env = buildPublicReviewCliEnv(source);
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/example',
      LC_ALL: 'C',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
      // The wrapper's placeholder token authenticates only to the loopback
      // runtime; `--bare` disables the keychain, so without it the CLI exits
      // "Not logged in" (the live Stage 2 failure on the Ollama wrapper).
      ANTHROPIC_AUTH_TOKEN: 'local-only',
    });
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
    expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('OPENCODE_CONFIG_CONTENT');
    expect(env).not.toHaveProperty('PRIVATE_APP_SETTING');
  });

  it('strips ambient, provider and inherited PortOS/forge credentials from Stitch evaluation', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin', HOME: '/home/example', PORTOS_API_TOKEN: 'ambient', GH_TOKEN: 'ambient-gh' },
      before: { PORTOS_API_TOKEN: 'session', GITHUB_TOKEN: 'forge' },
      provider: { command: 'claude', envVars: { PORTOS_API_TOKEN: 'override', GH_TOKEN: 'provider-forge', ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'local-only' } },
      cwd: '/tmp/stitch-evaluation',
      safetyProfile: 'stitch-evaluation',
    });
    expect(env.PWD).toBe('/tmp/stitch-evaluation');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('local-only');
    for (const name of ['PORTOS_API_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) expect(env).not.toHaveProperty(name);
  });

  it('applies the same allowlist after all provider and inherited layers are composed', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin', GH_TOKEN: 'ambient' },
      before: { GH_TOKEN: 'forge', AWS_PROFILE: 'cloud-profile' },
      provider: {
        envVars: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
          ANTHROPIC_AUTH_TOKEN: 'local-only',
          GH_TOKEN: 'provider-forge',
          OPENAI_API_KEY: 'provider-secret',
        },
      },
      cwd: '/tmp/public-review',
      safetyProfile: PUBLIC_REVIEW_EXECUTION_PROFILE,
    });

    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('local-only');
    expect(env.PWD).toBe('/tmp/public-review');
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('AWS_PROFILE');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('CLAUDECODE');
  });
});

describe('buildCliChildEnv — public-review profile, OpenCode harness', () => {
  // OpenCode is the natural way to drive a local Ollama model, and its whole
  // tool posture lives in OPENCODE_CONFIG_CONTENT — stripping the variable does
  // not harden the child, it points it back at the user's own
  // ~/.config/opencode. It survives on the same loopback terms as the local
  // Anthropic credential.
  it('hardens the OpenCode config and carries it through the allowlist', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin', GH_TOKEN: 'ambient' },
      provider: OLLAMA_OPENCODE,
      model: 'qwen2.5:7b',
      cwd: '/tmp/public-review',
      safetyProfile: PUBLIC_REVIEW_EXECUTION_PROFILE,
    });

    // One posture marker is enough here — `opencodeConfig.test.js` owns the
    // full matrix. What this test uniquely proves is that the hardened config
    // survives the allowlist while the credentials beside it do not.
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).tools).toEqual({ '*': false });
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('API_KEY');
  });

  it('leaves the ordinary (non-public-review) OpenCode config tool-enabled', () => {
    const env = buildCliChildEnv({ provider: OLLAMA_OPENCODE, model: 'qwen2.5:7b', cwd: '/tmp/work' });
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(config.permission['*']).toBe('deny'); // the provider's stored value, untouched
    expect(config.provider.ollama.models['qwen2.5:7b'].tool_call).toBe(true);
    expect(config).not.toHaveProperty('tools');
  });

  // The load-bearing invariant: whatever the vendor row declares eligible for
  // the gate must keep its hardened config through this allowlist. If the two
  // sides ever disagree, the stage spawns with the config stripped — OpenCode
  // then reads the user's own ~/.config/opencode, tools intact, while every
  // signal still reports an enforced tool-free gate.
  it('keeps the config for exactly the providers the vendor row makes eligible', () => {
    const relocated = {
      ...OLLAMA_OPENCODE,
      type: 'tui',
      envVars: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: { ollama: { options: { baseURL: 'http://192.0.2.10:11434/v1' } } },
        }),
      },
    };
    const eligible = { ...OLLAMA_OPENCODE, type: 'tui' };
    for (const provider of [eligible, relocated]) {
      const env = buildCliChildEnv({
        provider,
        model: 'qwen2.5:7b',
        cwd: '/tmp/public-review',
        safetyProfile: PUBLIC_REVIEW_EXECUTION_PROFILE,
      });
      expect(
        Object.hasOwn(env, 'OPENCODE_CONFIG_CONTENT'),
        provider === eligible ? 'eligible provider kept its config' : 'off-box provider was stripped',
      ).toBe(supportsPublicReviewProvider(provider));
    }
  });

  it('strips a config declaring a non-loopback endpoint, key and all', () => {
    const gatewayConfig = JSON.stringify({
      provider: { openrouter: { options: { baseURL: 'https://openrouter.ai/api/v1', apiKey: 'cloud-secret' } } },
    });
    expect(buildPublicReviewCliEnv({ PATH: '/usr/bin', OPENCODE_CONFIG_CONTENT: gatewayConfig }))
      .not.toHaveProperty('OPENCODE_CONFIG_CONTENT');
    // A config that no longer parses tells us nothing about the endpoint.
    expect(buildPublicReviewCliEnv({ OPENCODE_CONFIG_CONTENT: '{not json' }))
      .not.toHaveProperty('OPENCODE_CONFIG_CONTENT');
  });
});

describe('buildCliChildEnv — public-review profile, cloud endpoint', () => {
  it('strips the Anthropic credential when the base URL is not loopback', () => {
    const env = buildPublicReviewCliEnv({
      PATH: '/usr/bin',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
      ANTHROPIC_AUTH_TOKEN: 'cloud-secret',
      ANTHROPIC_API_KEY: 'cloud-key',
    });
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com');
    expect(env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    // No base URL at all means the cloud default — the credential stays out.
    expect(buildPublicReviewCliEnv({ ANTHROPIC_API_KEY: 'cloud-key' })).not.toHaveProperty('ANTHROPIC_API_KEY');
  });
});

describe('buildCliChildEnv — public-review-actions profile', () => {
  it('keeps runtime essentials without inherited credentials or config-path overlays', () => {
    const env = buildCliChildEnv({
      baseEnv: {
        PATH: '/usr/bin',
        HOME: '/home/example',
        CODEX_HOME: '/tmp/codex-home',
        XDG_CONFIG_HOME: '/tmp/config',
        SSL_CERT_FILE: '/tmp/cert.pem',
        OPENAI_API_KEY: 'codex-secret',
        GH_TOKEN: 'forge-secret',
        GITHUB_TOKEN: 'forge-secret-2',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        ANTHROPIC_AUTH_TOKEN: 'wrong-provider-secret',
        PRIVATE_APP_SETTING: 'must-not-forward',
      },
      before: { GH_TOKEN: 'before-forge', AWS_PROFILE: 'cloud-profile' },
      provider: { envVars: { GH_TOKEN: 'provider-forge', OPENAI_API_KEY: 'provider-secret' } },
      cwd: '/tmp/public-review-actions',
      safetyProfile: PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE,
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/example',
      PWD: '/tmp/public-review-actions',
    });
    expect(env).not.toHaveProperty('CODEX_HOME');
    expect(env).not.toHaveProperty('XDG_CONFIG_HOME');
    expect(env).not.toHaveProperty('SSL_CERT_FILE');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
    expect(env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(env).not.toHaveProperty('AWS_PROFILE');
    expect(env).not.toHaveProperty('PRIVATE_APP_SETTING');
  });

  it('keeps the local Claude wrapper endpoint and its placeholder token', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin', GH_TOKEN: 'forge-secret' },
      provider: { envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_SMALL_FAST_MODEL: 'small:7b' } },
      cwd: '/tmp/public-review-actions',
      safetyProfile: PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE,
    });
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_SMALL_FAST_MODEL: 'small:7b' });
    expect(env).not.toHaveProperty('GH_TOKEN');
  });

  // An allowlist carrying the wrapper's ENDPOINT but not its TUNING is the worst
  // of both: the stage reaches the local daemon and then runs it on Claude Code's
  // cloud-shaped ceilings — a 32K output cap and a 300s first-byte timeout that a
  // ~100K-token prefill can never meet. Derived from what composeProviderEnv
  // actually emits rather than a copy of the key list, so a knob added to
  // `claudeLocalEnvDefaults` and forgotten in an allowlist fails here.
  it('lets every local-Claude tuning knob through both public-review allowlists', () => {
    const envVars = { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' };
    // Maximally-configured so every conditional knob is emitted.
    const provider = { command: 'claude', ollamaBacked: true, thinking: false, envVars };
    const tuning = Object.keys(composeProviderEnv({ provider })).filter((key) => !(key in envVars));
    expect(tuning.length).toBeGreaterThan(0);

    for (const safetyProfile of [PUBLIC_REVIEW_EXECUTION_PROFILE, PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE]) {
      const env = buildCliChildEnv({
        baseEnv: { PATH: '/usr/bin', GH_TOKEN: 'forge-secret' },
        provider,
        cwd: '/tmp/public-review',
        safetyProfile,
      });
      for (const key of tuning) expect(env, `${safetyProfile} dropped ${key}`).toHaveProperty(key);
      expect(env).not.toHaveProperty('GH_TOKEN');
    }
  });
});

describe('buildCliChildEnv — web-only run', () => {
  it('keeps the model account and runtime essentials, and drops what could add tools or credentials', () => {
    const hostile = {
      CLAUDE_CODE_PLUGIN_DIRS: '/example/plugins', CLAUDE_CODE_SHELL_PREFIX: '/example/wrap', CLAUDE_CODE_EXTRA_BODY: '{}',
      CLAUDE_CODE_ENABLE_CFC: '1', NODE_OPTIONS: '--require /example/hook.js', GH_TOKEN: 'fake-forge', SSH_AUTH_SOCK: '/example/agent.sock',
      PORTOS_API_TOKEN: 'fake-session', DISABLE_AUTOUPDATER: '1',
    };
    const account = { ANTHROPIC_API_KEY: 'fake-key', CLAUDE_CONFIG_DIR: '/example/account' };
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/bin', HOME: '/example/home', GH_TOKEN: 'fake-base', SSH_AUTH_SOCK: '/example/base.sock' },
      before: { CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_PLUGIN_DIRS: '/example/settings-plugins' },
      provider: {
        id: 'claude-code', type: 'cli', command: 'claude',
        envVars: { ...hostile, ...account, CLAUDE_CODE_SAFE_MODE: '0', CLAUDE_CODE_RESTRICTED: '0', ENABLE_CLAUDEAI_MCP_SERVERS: 'true' },
      },
      cwd: '/example/scratch', webOnly: true, webOnlyProxyUrl: 'http://127.0.0.1:1',
    });
    for (const key of Object.keys(hostile)) expect(env).not.toHaveProperty(key);
    expect(env).toMatchObject({
      ...account, PATH: '/bin', HOME: '/example/home', PWD: '/example/scratch', CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_SAFE_MODE: '1', CLAUDE_CODE_RESTRICTED: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    });
  });

  it('routes everything through the egress guard, whatever proxy settings are saved', () => {
    const saved = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap((key) => [[key, 'http://proxy.example.com'], [key.toLowerCase(), 'http://proxy.example.com']]));
    const layer = { ...saved, NO_PROXY: '*', no_proxy: '*', CLAUDE_CODE_PROXY_RESOLVES_HOSTS: '1' };
    const guard = 'http://portos:fake@127.0.0.1:1';
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/bin', ...layer }, before: layer, provider: { command: 'claude', envVars: layer }, webOnly: true, webOnlyProxyUrl: guard,
    });
    expect(Object.fromEntries(Object.entries(env).filter(([key]) => /proxy/i.test(key))))
      .toEqual({ HTTP_PROXY: guard, HTTPS_PROXY: guard, http_proxy: guard, https_proxy: guard });
  });

  it('refuses to build a web-only env without the guard', () => {
    expect(() => buildCliChildEnv({ baseEnv: {}, provider: { command: 'claude' }, webOnly: true })).toThrow(/egress guard/);
  });
});

describe('buildCliChildEnv — PWD pin and CLAUDECODE strip', () => {
  it('pins PWD to the spawn cwd, overriding a stale inherited value (#3193)', () => {
    const env = buildCliChildEnv({ baseEnv: { PWD: '/repos/PortOS' }, cwd: '/repos/my-app' });
    expect(posixPath(env.PWD)).toBe('/repos/my-app');
  });

  it('leaves the inherited PWD alone when no cwd is passed', () => {
    expect(posixPath(buildCliChildEnv({ baseEnv: { PWD: '/repos/PortOS' } }).PWD)).toBe('/repos/PortOS');
  });

  // The pin runs LAST, over the composed object — so a provider that sets its
  // own PWD cannot re-point the child at the wrong repo.
  it('pins PWD over a provider-supplied PWD', () => {
    const env = buildCliChildEnv({
      baseEnv: {}, provider: { envVars: { PWD: '/somewhere/else' } }, cwd: '/repos/my-app',
    });
    expect(posixPath(env.PWD)).toBe('/repos/my-app');
  });

  it('strips CLAUDECODE from every layer that could supply it', () => {
    const env = buildCliChildEnv({
      baseEnv: { CLAUDECODE: '1' },
      before: { CLAUDECODE: '1' },
      provider: { envVars: { CLAUDECODE: '1' } },
      extra: { CLAUDECODE: '1' },
    });
    expect(env.CLAUDECODE).toBeUndefined();
  });
});

describe('buildCliChildEnv — pm2 guard', () => {
  it('leaves PATH untouched without `guard` (Run Prompt / fire-and-collect paths)', () => {
    const env = buildCliChildEnv({ baseEnv: { PATH: '/usr/bin' } });
    expect(posixPath(env.PATH)).toBe('/usr/bin');
    expect(env.PORTOS_REAL_PM2).toBeUndefined();
  });

  // Load-bearing: the shim must sit on the FINAL PATH. Prepending it before the
  // provider's override would let a `--dangerously-skip-permissions` agent reach
  // the real pm2 and `pm2 kill` the shared daemon.
  it('prepends the guard shim onto the PATH a provider override produced', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin' },
      provider: { envVars: { PATH: '/provider/bin' } },
      guard: true,
    });
    expect(env.PATH.startsWith(`${AGENT_GUARD_BIN}`)).toBe(true);
    expect(posixPath(env.PATH)).toContain('/provider/bin');
    expect(posixPath(env.PATH)).not.toContain('/usr/bin');
  });
});

// composeProviderEnv is the same layering WITHOUT a base env, PWD pin, or strip
// — for the two sites that build a DELTA someone else bases and spawns. Those
// are exactly the sites an earlier draft of the guard could not see, and where
// the OpenCode sweep was missed once before.
describe('composeProviderEnv — delta for sites that do not spawn directly', () => {
  it('widens Claude Code output for Ollama harnesses while preserving explicit provider overrides', () => {
    const localClaude = { command: '/usr/local/bin/claude', ollamaBacked: true, envVars: {} };
    expect(composeProviderEnv({ provider: localClaude }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('65536');
    expect(composeProviderEnv({
      provider: { ...localClaude, envVars: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '48000' } },
    }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('48000');

    expect(composeProviderEnv({
      provider: { command: 'claude', ollamaBacked: false, envVars: {} },
    }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    expect(composeProviderEnv({
      provider: { command: 'opencode', ollamaBacked: true, envVars: {} },
    }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
  });

  // #6466 named the shipped `mtplx` API record for `localRuntimeKind`, but this
  // module's Claude-local tuning gates on `isClaudeCommand`, not
  // `localRuntimeKind` directly — a plain `type: 'api'` record with no
  // `command` was never a Claude harness and must not become one now.
  it('leaves the bare mtplx API record untouched — no command, so no Claude tuning', () => {
    const mtplxApiProvider = { id: 'mtplx', type: 'api', endpoint: 'http://127.0.0.1:8000/v1', envVars: {} };
    const env = composeProviderEnv({ provider: mtplxApiProvider });
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    expect(env.API_TIMEOUT_MS).toBeUndefined();
  });

  // A local daemon sends nothing until prefill completes, and Claude Code has
  // four independent ceilings on that silence — the binding one being the Bun
  // fetch timeout (~360s) that only `API_FORCE_IDLE_TIMEOUT=0` disables. With
  // any of them at its stock value every attempt is cancelled mid-prefill and
  // re-sent, so the run sits at `API error · Retrying … attempt 1/10` forever
  // without ever being unhealthy (agent-e057cca7, 2026-09-04).
  it('widens every Claude request ceiling past a local prefill, never for a cloud model', () => {
    const localClaude = { command: '/usr/local/bin/claude', ollamaBacked: true, envVars: {} };
    expect(composeProviderEnv({ provider: localClaude })).toMatchObject({
      API_TIMEOUT_MS: '3600000',
      API_FORCE_IDLE_TIMEOUT: '0',
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '1800000',
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: '1800000',
    });
    expect(composeProviderEnv({
      provider: { ...localClaude, envVars: { API_TIMEOUT_MS: '900000', API_FORCE_IDLE_TIMEOUT: '1' } },
    })).toMatchObject({ API_TIMEOUT_MS: '900000', API_FORCE_IDLE_TIMEOUT: '1' });

    for (const provider of [
      { command: 'claude', envVars: {} },
      { command: 'opencode', ollamaBacked: true, envVars: {} },
    ]) {
      const env = composeProviderEnv({ provider });
      expect(env.API_TIMEOUT_MS).toBeUndefined();
      expect(env.API_FORCE_IDLE_TIMEOUT).toBeUndefined();
      expect(env.CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS).toBeUndefined();
      expect(env.CLAUDE_STREAM_IDLE_TIMEOUT_MS).toBeUndefined();
    }
  });

  it('disables Claude/Ollama thinking when the provider requests it', () => {
    const localClaude = { command: 'claude', ollamaBacked: true, thinking: false, envVars: {} };
    expect(composeProviderEnv({ provider: localClaude }).MAX_THINKING_TOKENS).toBe('0');
    expect(composeProviderEnv({ provider: { ...localClaude, thinking: true } }).MAX_THINKING_TOKENS).toBeUndefined();
  });

  it('emits only the provider layers, with no base env, PWD, or strip', () => {
    const delta = composeProviderEnv({
      before: { GH_TOKEN: 'forge' },
      provider: { envVars: { GH_TOKEN: 'provider', CLAUDECODE: '1' } },
    });
    // No process.env keys leak in — the consumer supplies the base.
    expect(delta).toEqual({ GH_TOKEN: 'provider', CLAUDECODE: '1' });
    // And no PWD is invented for a caller that has no cwd to pin.
    expect(delta.PWD).toBeUndefined();
  });

  it('keeps the same layer order buildCliChildEnv uses', () => {
    expect(composeProviderEnv({
      before: { K: 'before' },
      provider: { envVars: { K: 'provider' } },
      extra: { K: 'extra' },
    }).K).toBe('extra');
  });

  it('declares the OpenCode models map for the runner payload (#2243/#2190)', () => {
    // agentLifecycle hands this to the cos-runner over HTTP, which has no
    // provider record of its own — so the map has to be baked in HERE or the
    // runner-spawned agent rejects its own --model.
    const delta = composeProviderEnv({ provider: OLLAMA_OPENCODE, model: 'llama3.1:8b' });
    expect(declaredModels(delta).sort()).toEqual(['llama3.1:8b', 'qwen2.5:7b']);
  });

  it('hands the shipped Claude SGLang TUI its Anthropic wiring, and no OpenCode config', () => {
    // Acceptance path for the seeded pair: a CoS task assigned this provider
    // spawns `claude --dangerously-skip-permissions` with exactly this env.
    const provider = SHIPPED_PROVIDERS.providers['claude-sglang-tui'];
    expect(provider.command).toBe('claude');
    expect(provider.args).toEqual(['--dangerously-skip-permissions']);

    const env = composeProviderEnv({ provider, model: 'qwen3.8-27b' });

    // Without this, Claude Code's per-request attribution hash is the first
    // token to differ between turns and SGLang re-prefills the whole prompt.
    expect(env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
    // Server ROOT: the Anthropic SDK appends /v1/messages itself.
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:18021');
    expect(env.ANTHROPIC_BASE_URL).not.toMatch(/\/v\d+\/?$/);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sglang');

    // `sglangBacked` also marks the OpenCode wrappers, but the OpenCode config
    // is gated on the COMMAND — a `claude` harness must not receive one.
    expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();

    // The 32K-output wedge is a property of "local thinking model behind the
    // claude binary", not of Ollama — a run that reasons past the default ceiling
    // hangs forever at an empty composer, and thinking cannot be turned off here.
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('65536');
  });

  it('widens the Claude output ceiling for any LOCAL backend, never a hosted one', () => {
    const forClaude = (extra) => composeProviderEnv({ provider: { command: 'claude', envVars: {}, ...extra } });

    for (const marker of ['ollamaBacked', 'lmstudioBacked', 'sglangBacked', 'llamaBacked', 'mtplxBacked', 'vllmBacked']) {
      expect(forClaude({ [marker]: true }).CLAUDE_CODE_MAX_OUTPUT_TOKENS, marker).toBe('65536');
    }
    // OrcaRouter is a hosted gateway whose upstream models own their own output
    // budgets — the same carve-out localRuntimeKind makes.
    expect(forClaude({ orcarouterBacked: true }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    // And a cloud Claude provider is untouched.
    expect(forClaude({}).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    // The marker alone isn't enough: an OpenCode wrapper is not a Claude harness.
    expect(composeProviderEnv({ provider: { command: 'opencode', sglangBacked: true, envVars: {} } })
      .CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
  });

  it('reserves room for Splash prompts and preserves explicit harness budgets through review filtering', () => {
    const provider = { command: 'claude', splashBacked: true };
    const defaults = composeProviderEnv({ provider });
    expect(defaults).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '65536', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
    });
    const settings = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '262144', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16000' };
    expect(composeProviderEnv({ provider: { ...provider, envVars: settings } })).toMatchObject(settings);
    const userPreset = { ...provider, presetKind: 'derived', envVars: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '65536',
    }, harnessContext: { tokens: 1000000 } };
    expect(composeProviderEnv({ provider: userPreset }).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000');
    expect(composeProviderEnv({ provider: { ...userPreset, harnessContext: null } }).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('65536');
    expect(buildPublicReviewCliEnv(settings)).toMatchObject(settings);
    expect(buildPublicReviewActionsCliEnv(settings)).toMatchObject(settings);
  });

  it.each([
    [32768, '8192'],
    [73728, '18432'],
    [131072, '32768'],
    [262144, '65536'],
  ])('leaves input room in a chosen local Claude window of %i tokens', (tokens, output) => {
    const provider = { command: 'claude', ollamaBacked: true, harnessContext: { tokens },
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' } };
    expect(composeProviderEnv({ provider })).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(tokens), CLAUDE_CODE_MAX_OUTPUT_TOKENS: output,
    });
    provider.envVars.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '48000';
    expect(composeProviderEnv({ provider }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('48000');
  });

  it('emits MAX_THINKING_TOKENS only where an omitted thinking field means OFF', () => {
    // Ollama's Anthropic endpoint maps an omitted `thinking` field to its
    // non-thinking mode, so the var is a real off switch there. SGLang falls
    // through to Qwen3.8's chat-template default (thinking ON), so emitting it
    // would look like an off switch while changing nothing.
    const off = (extra) => composeProviderEnv({ provider: { command: 'claude', thinking: false, envVars: {}, ...extra } });
    expect(off({ ollamaBacked: true }).MAX_THINKING_TOKENS).toBe('0');
    expect(off({ sglangBacked: true }).MAX_THINKING_TOKENS).toBeUndefined();
  });

  it('is what buildCliChildEnv layers over its base env', () => {
    const layers = { before: { A: '1' }, provider: { envVars: { B: '2' } }, extra: { C: '3' } };
    expect(buildCliChildEnv({ baseEnv: {}, ...layers })).toEqual({ ...composeProviderEnv(layers), ...expectedCompilerCache() });
  });
});

// One case per real call site, asserting the precedence THAT site depends on.
// The sites do not all layer the same way, so a single "extra wins" rule would
// have silently changed two of them — these pin the actual contracts.
describe('buildCliChildEnv — per-call-site composition', () => {
  it('runner.js / cliProviderRun.js: provider.envVars over baseEnv, guarded only for the runner', () => {
    const args = { baseEnv: { PATH: '/usr/bin' }, provider: { envVars: { A: 'provider' } }, cwd: '/w' };
    expect(buildCliChildEnv({ ...args, guard: true }).A).toBe('provider');
    expect(buildCliChildEnv({ ...args, guard: true }).PATH).toContain(AGENT_GUARD_BIN);
    // The fire-and-collect path is not an agent — it must stay unguarded.
    expect(posixPath(buildCliChildEnv(args).PATH)).toBe('/usr/bin');
  });

  it('cliProviderRun.js: honors a sanitized baseEnv instead of process.env', () => {
    // The autofixer passes an allowlist so host credentials never reach the CLI —
    // so the builder must not smuggle process.env back in under it.
    const env = buildCliChildEnv({ baseEnv: { PATH: '/usr/bin' }, provider: { envVars: {} }, cwd: '/w' });
    expect(Object.keys(env).sort()).toEqual(['PATH', 'PWD', ...Object.keys(expectedCompilerCache('/w'))].sort());
  });

  it('agentCliSpawning.js: forgeToken/claudeSettings sit UNDER provider.envVars', () => {
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin' },
      before: { GH_TOKEN: 'forge', AWS_PROFILE: 'from-settings' },
      provider: { envVars: { GH_TOKEN: 'provider' } },
      model: 'opus',
      cwd: '/w',
      guard: true,
    });
    expect(env.GH_TOKEN).toBe('provider');       // explicit provider credential wins
    expect(env.AWS_PROFILE).toBe('from-settings'); // non-conflicting settings survive
    expect(env.PWD).toBe('/w');
    expect(env.PATH).toContain(AGENT_GUARD_BIN);
  });

  it('tuiPromptRunner.js / tuiUsageScrape.js: TERM/COLORTERM beat provider.envVars', () => {
    const env = buildCliChildEnv({
      baseEnv: { TERM: 'dumb' },
      provider: { envVars: { TERM: 'vt100', COLORTERM: '' } },
      cwd: '/sandbox',
      extra: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
    expect(env.TERM).toBe('xterm-256color');
    expect(env.COLORTERM).toBe('truecolor');
    expect(env.PWD).toBe('/sandbox');
    // A PTY prompt run is not an agent — no shim.
    expect(env.PORTOS_REAL_PM2).toBeUndefined();
  });

  it('cos-runner/index.js: request envVars over process.env, no OpenCode layer, unguarded', () => {
    // Mirrors the real call exactly — `before: envVars`, no provider record. The
    // runner receives an ALREADY-composed delta over HTTP (agentLifecycle built it
    // with composeProviderEnv), so this side must add only the base, the pin, and
    // the strip; inventing an OpenCode config here would clobber the baked-in one.
    const env = buildCliChildEnv({
      baseEnv: { A: 'base', PATH: '/usr/bin', CLAUDECODE: '1' },
      before: { A: 'request', OPENCODE_CONFIG_CONTENT: '{"baked":"upstream"}' },
      cwd: '/workspace',
    });
    expect(env).toEqual({
      A: 'request',
      OPENCODE_CONFIG_CONTENT: '{"baked":"upstream"}',
      PATH: '/usr/bin',
      PWD: '/workspace',
      ...expectedCompilerCache('/workspace'),
    });
  });

  it('cos-runner/index.js: an auth-only descriptor never regenerates a layer over the POSTed delta', () => {
    // The full two-hop shape every runner-owned spawn really takes: PortOS
    // composes the delta from the FULL provider record, then POSTs it alongside
    // `cliProviderAuthDescriptor`'s identity-only view. Regenerating any layer
    // from that partial view lands ABOVE `before`, so it replaces the complete
    // value with a worse one — the OpenCode config rebuilt with an empty models
    // map, which stops `--model ollama/<id>` resolving and drops the run onto
    // OpenCode's own catalog. Asserted on the composed env, not on one key, so
    // a future generative layer added to composeProviderEnv is covered too.
    const envVars = composeProviderEnv({ provider: OLLAMA_OPENCODE, model: 'qwen3-coder:30b' });
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin' },
      before: envVars,
      provider: cliProviderAuthDescriptor(OLLAMA_OPENCODE),
      cwd: '/workspace',
    });

    expect(declaredModels(env)).toContain('qwen3-coder:30b');
    expect(env).toEqual({ ...envVars, PATH: '/usr/bin', PWD: '/workspace', ...expectedCompilerCache('/workspace') });
  });

  it('retains ambient auth for the selected provider when the runner supplies its descriptor', () => {
    // The descriptor's other half: inert for composition (above), but still the
    // input `buildSafeCliBaseEnv` picks the ambient-auth allowlist from — which
    // is the whole reason the runner is POSTed one.
    const provider = { id: 'codex', command: 'codex', envVars: { OPENAI_API_KEY: 'not serialized' } };
    const env = buildCliChildEnv({
      baseEnv: { PATH: '/usr/bin', OPENAI_API_KEY: 'ambient-key' },
      provider: cliProviderAuthDescriptor(provider),
      cwd: '/workspace',
    });

    expect(env.OPENAI_API_KEY).toBe('ambient-key');
  });

  it('askService.js: no cwd means no PWD is invented', () => {
    const env = buildCliChildEnv({ baseEnv: { PATH: '/usr/bin' }, provider: { envVars: {} }, model: 'opus' });
    expect(env.PWD).toBeUndefined();
  });

  it('visionCli.js: the image dir is pinned as PWD so the CLI can find the file', () => {
    const env = buildCliChildEnv({
      baseEnv: { PWD: '/repos/PortOS' }, provider: OLLAMA_OPENCODE, model: 'llava:7b', cwd: '/tmp/portos-vision-x',
    });
    expect(posixPath(env.PWD)).toBe('/tmp/portos-vision-x');
    // And the vision model is declared, so `--model ollama/llava:7b` is accepted.
    expect(declaredModels(env)).toContain('llava:7b');
  });
});

it('admits only opted-in bootstrap auth in ordinary and no-tool runs and strips it from actions', () => {
  const provider = { command: 'claude', credentialBootstrap: { command: 'token-cli', envCommand: ['token-cli', 'env'] } };
  const bootstrapEnv = { ANTHROPIC_AUTH_TOKEN: 'example-token', ANTHROPIC_BASE_URL: 'https://api.example.com',
    PATH: '/untrusted', NODE_OPTIONS: '--require=untrusted', OPENCODE_CONFIG_CONTENT: '{}', GH_TOKEN: 'example-forge-token' };
  const options = { baseEnv: { PATH: '/safe' }, provider, bootstrapEnv, cwd: '/scratch' };
  const ordinary = buildCliChildEnv(options);
  expect(ordinary.ANTHROPIC_AUTH_TOKEN).toBe('example-token');
  expect(ordinary.PATH).toBe('/safe');
  expect(ordinary).not.toHaveProperty('NODE_OPTIONS');
  const noTool = buildCliChildEnv({ ...options, safetyProfile: PUBLIC_REVIEW_EXECUTION_PROFILE });
  expect(noTool.ANTHROPIC_AUTH_TOKEN).toBe('example-token');
  expect(noTool.ANTHROPIC_BASE_URL).toBe('https://api.example.com');
  expect(noTool.PATH).toBe('/safe');
  for (const key of ['NODE_OPTIONS', 'OPENCODE_CONFIG_CONTENT', 'GH_TOKEN']) expect(noTool).not.toHaveProperty(key);
  const actions = buildCliChildEnv({ ...options, safetyProfile: PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE });
  expect(actions).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  expect(actions).not.toHaveProperty('ANTHROPIC_BASE_URL');
  expect(buildCliChildEnv({ ...options, provider: { command: 'claude' }, safetyProfile: PUBLIC_REVIEW_EXECUTION_PROFILE })).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
});

describe('identity-free Windows children', () => {
  it('spawns a trusted task with a local compiler cache while public reviews stay isolated', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'portos-torch-test-'));
    const originalProcess = process;
    try {
      vi.stubGlobal('process', { ...originalProcess, platform: 'win32' });
      const baseEnv = { SystemRoot: 'C:\\Windows', PORTOS_API_TOKEN: 'test-secret' };
      const env = buildCliChildEnv({ baseEnv, cwd });
      // libuv fills required Windows variables from the native parent's env.
      // Remove identity there too so the spawned fixture stays identity-free.
      for (const key of ['USER', 'LOGNAME', 'LNAME', 'USERNAME']) vi.stubEnv(key, undefined);
      const received = JSON.parse(execFileSync(originalProcess.execPath,
        ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { cwd, env, windowsHide: true, encoding: 'utf8' }));
      expect(received.TORCHINDUCTOR_CACHE_DIR).toBe(join(cwd, '.cache', 'torchinductor'));
      for (const key of ['USER', 'LOGNAME', 'LNAME', 'USERNAME', 'PORTOS_API_TOKEN']) expect(received[key]).toBeUndefined();
      expect(buildCliChildEnv({ baseEnv: { TORCHINDUCTOR_CACHE_DIR: join(cwd, 'custom') }, cwd }).TORCHINDUCTOR_CACHE_DIR)
        .toBe(join(cwd, 'custom'));
      for (const safetyProfile of [PUBLIC_REVIEW_EXECUTION_PROFILE, PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE]) {
        expect(buildCliChildEnv({ baseEnv, cwd, safetyProfile }).TORCHINDUCTOR_CACHE_DIR).toBeUndefined();
      }
      // Media children use the inherited server environment, not the CLI projection.
      // They also need the fallback if the server itself has no account identity.
      vi.stubGlobal('process', { ...originalProcess, platform: 'win32', env: baseEnv });
      expect(safeChildProcessEnv().TORCHINDUCTOR_CACHE_DIR).toMatch(/[\\/]cache[\\/]torchinductor$/);
      expect(safeChildProcessEnv({ TORCHINDUCTOR_CACHE_DIR: join(cwd, 'media') }).TORCHINDUCTOR_CACHE_DIR)
        .toBe(join(cwd, 'media'));
      vi.stubGlobal('process', { ...originalProcess, platform: 'linux' });
      expect(buildCliChildEnv({ baseEnv, cwd }).TORCHINDUCTOR_CACHE_DIR).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
