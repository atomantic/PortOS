import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { CREDENTIALS } from './credentialRegistry.js';
import { adoptPathDirs, buildSafeCliBaseEnv, cliProbeEnv, serverSecretEnvKeys, withoutServerSecretsEnv, findCommandOnPath, safeChildProcessEnv, softwareInstallerEnv, stripDebugMallocEnv, whichFirst } from './processEnv.js';

describe('cliProbeEnv', () => {
  it('keeps the selected vendor auth and runtime keys with explicit overrides', () => {
    const env = {
      Path: '/example/bin', PATHEXT: '.EXE;.CMD', HOME: '/example/home',
      OPENAI_API_KEY: 'example-openai', ANTHROPIC_API_KEY: 'example-anthropic',
      PGPASSWORD: 'example-db', PRIVACY_VAULT_KEY: 'example-vault', PORTOS_API_TOKEN: 'example-portos',
    };
    const probe = cliProbeEnv({ command: 'codex', envVars: { HOME: '/example/config', PRESET_FLAG: 'on' } }, null, env);
    expect(probe).toEqual({
      Path: '/example/bin', PATHEXT: '.EXE;.CMD', HOME: '/example/config',
      OPENAI_API_KEY: 'example-openai', PRESET_FLAG: 'on',
    });
  });
});

describe('softwareInstallerEnv', () => {
  it('disables tap auto-updates and dependent upgrades but refreshes package metadata', () => {
    expect(softwareInstallerEnv({ PATH: '/usr/bin' })).toMatchObject({
      PATH: '/usr/bin',
      HOMEBREW_NO_AUTO_UPDATE: '1',
      HOMEBREW_FORCE_API_AUTO_UPDATE: '1',
      HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1',
    });
  });
});

describe('stripDebugMallocEnv', () => {
  it('drops every key that starts with "Malloc"', () => {
    const out = stripDebugMallocEnv({
      PATH: '/usr/bin',
      HOME: '/Users/x',
      MallocStackLogging: '1',
      MallocScribble: '1',
      MallocCheckHeapEach: '100',
      MallocNanoZone: '0',
    });
    expect(out).toEqual({ PATH: '/usr/bin', HOME: '/Users/x' });
  });

  it('preserves keys that contain but do not start with "Malloc"', () => {
    const out = stripDebugMallocEnv({ MY_MallocFlag: 'keep', MallocFlag: 'drop' });
    expect(out).toEqual({ MY_MallocFlag: 'keep' });
  });

  it('returns an empty object for an empty env', () => {
    expect(stripDebugMallocEnv({})).toEqual({});
  });

  it('does not mutate the input', () => {
    const input = { PATH: '/x', MallocStackLogging: '1' };
    stripDebugMallocEnv(input);
    expect(input).toEqual({ PATH: '/x', MallocStackLogging: '1' });
  });
});

describe('safeChildProcessEnv', () => {
  it('strips process-level Malloc keys and applies overrides', () => {
    const oldPath = process.env.PATH;
    const oldMalloc = process.env.MallocStackLogging;
    const oldPortosTest = process.env.PORTOS_PROCESS_ENV_TEST;
    process.env.PATH = '/usr/bin';
    process.env.MallocStackLogging = '0';
    process.env.PORTOS_PROCESS_ENV_TEST = 'parent';

    try {
      const out = safeChildProcessEnv({
        PORTOS_PROCESS_ENV_TEST: 'child',
        EXTRA: '1',
        MallocOverride: 'drop',
      });

      expect(out.PATH).toBe('/usr/bin');
      expect(out.MallocStackLogging).toBeUndefined();
      expect(out.MallocOverride).toBeUndefined();
      expect(out.PORTOS_PROCESS_ENV_TEST).toBe('child');
      expect(out.EXTRA).toBe('1');
      expect(process.env.MallocStackLogging).toBe('0');
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldMalloc === undefined) delete process.env.MallocStackLogging;
      else process.env.MallocStackLogging = oldMalloc;
      if (oldPortosTest === undefined) delete process.env.PORTOS_PROCESS_ENV_TEST;
      else process.env.PORTOS_PROCESS_ENV_TEST = oldPortosTest;
    }
  });
});

describe('buildSafeCliBaseEnv', () => {
  it('keeps CLI essentials and provider auth while dropping unrelated app variables', () => {
    const env = buildSafeCliBaseEnv({
      PATH: '/usr/bin',
      HOME: '/home/example',
      CODEX_HOME: '/tmp/example-codex',
      SSH_AUTH_SOCK: '/tmp/example-agent.sock',
      GH_TOKEN: 'owner-token',
      GITHUB_TOKEN: 'owner-token-alias',
      ANTHROPIC_API_KEY: 'unselected-provider-key',
      PRIVATE_APP_AUTH_KEYS: 'sidecar-secret',
      PRIVATE_APP_TOKEN: 'sidecar-token',
    });

    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/example',
      CODEX_HOME: '/tmp/example-codex',
      SSH_AUTH_SOCK: '/tmp/example-agent.sock',
      GH_TOKEN: 'owner-token',
      GITHUB_TOKEN: 'owner-token-alias',
    });
  });

  it('keeps only the selected provider auth and drops paid keys for local providers', () => {
    const source = {
      ANTHROPIC_API_KEY: 'claude-key',
      CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth',
      OPENAI_API_KEY: 'openai-key',
    };

    expect(buildSafeCliBaseEnv(source, { id: 'claude-code', command: 'claude' })).toEqual({
      ANTHROPIC_API_KEY: 'claude-key',
      CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth',
    });
    expect(buildSafeCliBaseEnv(source, { id: 'opencode-ollama', command: 'opencode', ollamaBacked: true })).toEqual({});
  });

  it('does not mutate the source environment', () => {
    const source = { PATH: '/usr/bin', PRIVATE_APP_AUTH_KEYS: 'sidecar-secret' };
    buildSafeCliBaseEnv(source);
    expect(source).toEqual({ PATH: '/usr/bin', PRIVATE_APP_AUTH_KEYS: 'sidecar-secret' });
  });
});

describe('whichFirst', () => {
  // `node` (both `which node` and `where node`) is on PATH wherever this runs.
  it('resolves an on-PATH binary to an absolute path', async () => {
    const resolved = await whichFirst('node');
    expect(resolved).toBeTruthy();
    expect(basename(resolved).toLowerCase()).toContain('node');
  });

  it('returns the FIRST line when the probe reports several matches', async () => {
    // The contract is single-line: `where` on Windows can print several paths;
    // whichFirst must return exactly one, never a multi-line blob.
    const resolved = await whichFirst('node');
    expect(resolved).not.toContain('\n');
    expect(resolved).not.toContain('\r');
  });

  it('returns null for a binary that is not on PATH', async () => {
    const resolved = await whichFirst('portos-nonexistent-binary-xyz-2392');
    expect(resolved).toBeNull();
  });
});

describe('findCommandOnPath', () => {
  it('resolves against the supplied child PATH without needing which/where', () => {
    const nodePath = process.execPath;
    const resolved = findCommandOnPath(basename(nodePath), {
      env: { PATH: dirname(nodePath), Path: dirname(nodePath) },
    });
    expect(resolved).toBe(nodePath);
  });

  it('returns null when the child PATH excludes the command', () => {
    const resolved = findCommandOnPath(basename(process.execPath), { env: { PATH: '', Path: '' } });
    expect(resolved).toBeNull();
  });

  it('resolves a relative child PATH entry from the child working directory', () => {
    const nodePath = process.execPath;
    const resolved = findCommandOnPath(basename(nodePath), {
      env: { PATH: '.' },
      cwd: dirname(nodePath),
    });
    expect(resolved).toBe(nodePath);
  });
});

describe('adoptPathDirs', () => {
  const IS_WIN = process.platform === 'win32';
  let root;
  let originalPath;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'portos-adopt-path-'));
    originalPath = process.env.PATH;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  });

  // A package manager that installed into a directory this process's PATH does
  // not name (winget's Links dir, npm's global prefix) is invisible to both
  // findCommandOnPath AND the bare-name spawns children make until it is here.
  it('appends a real directory and reports it, skipping one that does not exist', () => {
    const missing = join(root, 'never-created');

    expect(adoptPathDirs([root, missing])).toEqual([root]);

    const entries = process.env.PATH.split(delimiter);
    expect(entries).toContain(root);
    // A dead entry taxes every later PATH walk, so it must never be added.
    expect(entries).not.toContain(missing);
  });

  it('does not re-add a directory PATH already carries', () => {
    adoptPathDirs([root]);
    const afterFirst = process.env.PATH;

    expect(adoptPathDirs([root, root])).toEqual([]);
    expect(process.env.PATH).toBe(afterFirst);
  });

  // Windows PATH mixes casings freely and its paths are case-insensitive, so a
  // case-sensitive compare would append a duplicate of an entry already there.
  it.runIf(IS_WIN)('matches an existing Windows PATH entry regardless of case', () => {
    process.env.PATH = `${originalPath}${delimiter}${root.toUpperCase()}`;
    const before = process.env.PATH;

    expect(adoptPathDirs([root])).toEqual([]);
    expect(process.env.PATH).toBe(before);
  });
});

describe('withoutServerSecretsEnv', () => {
  const env = {
    PATH: '/usr/bin', HOME: '/home/example', NODE_ENV: 'production', PORT: '5555',
    PRIVACY_VAULT_KEY: 'k', PGPASSWORD: 'p', PGHOST: 'h', PGDATABASE: 'd',
    PORTOS_API_TOKEN: 't', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g',
    CLAUDE_CODE_OAUTH_TOKEN: 'claude-session', Claude_Code_OAuth_Token: 'mixed-case-session',
    GEMINI_CLI_AUTH_TOKEN: 'gemini-session',
    FAL_KEY: 'fal', RUNWAYML_API_SECRET: 'runway', REACTOR_API_KEY: 'reactor', ELEVENLABS_API_KEY: 'elevenlabs', ARTIFICIAL_ANALYSIS_API_KEY: 'catalog',
    HUGGINGFACE_TOKEN: 'hf', HUGGINGFACE_HUB_TOKEN: 'hf', HUGGINGFACEHUB_API_TOKEN: 'hf', HUGGING_FACE_HUB_TOKEN: 'hf',
    PgPassword: 'mixed-case', DATABASE_URL: 'app-owned', STRIPE_KEY: 'app-owned', PGP_NOTE: 'not a libpq var',
  };

  it('drops the vault key, PG*, PortOS tokens and provider keys but keeps ordinary variables', () => {
    expect(withoutServerSecretsEnv(env)).toEqual({
      PATH: '/usr/bin', HOME: '/home/example', NODE_ENV: 'production', PORT: '5555',
      DATABASE_URL: 'app-owned', STRIPE_KEY: 'app-owned', PGP_NOTE: 'not a libpq var',
    });
  });

  it('drops the variable of every credential PortOS keeps in its private store', () => {
    const names = CREDENTIALS.filter((credential) => credential.privateStore).flatMap((credential) => credential.envVars);
    expect(names).toEqual(expect.arrayContaining(['TOPAZ_API_KEY', 'TELEGRAM_BOT_TOKEN', 'STITCH_API_KEY']));
    expect(withoutServerSecretsEnv(Object.fromEntries(names.map((name) => [name, 'value'])))).toEqual({});
  });

  it('lets a child keep the credentials it needs by design', () => {
    const out = withoutServerSecretsEnv(env, { keep: ['OPENAI_API_KEY'] });
    expect(out.OPENAI_API_KEY).toBe('o');
    expect(out).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(serverSecretEnvKeys(env, { keep: ['OPENAI_API_KEY'] })).not.toContain('OPENAI_API_KEY');
  });
});
