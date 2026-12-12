import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The npm-prefix probe shells out; PATH adoption is covered by lib/npmGlobalBin.test.js.
const npmGlobalBin = vi.hoisted(() => ({ adoptNpmGlobalBinDir: vi.fn(async () => null) }));
vi.mock('../lib/npmGlobalBin.js', () => npmGlobalBin);

// `opencode models` reads a cache file this module primes over the network.
// Unmocked, the suite would fetch a multi-megabyte catalog and overwrite the
// developer's real `~/.cache/opencode/models.json`.
const opencodeCatalog = vi.hoisted(() => ({
  primeOpencodeCatalogCache: vi.fn(async () => ({ primed: true, reason: 'stubbed' })),
}));
vi.mock('../lib/opencodeCatalogCache.js', () => opencodeCatalog);

const providerService = vi.hoisted(() => ({
  // `listProviders()` resolves the records as an ARRAY — the envelope
  // (`{ activeProvider, providers: [...] }`) is `getAllProviders`'s shape, and
  // mocking the wrong one is exactly how a caller's `Array.isArray` guard
  // silently yields an empty list.
  listProviders: vi.fn(),
  updateProvider: vi.fn(async () => ({})),
}));
vi.mock('./provider/providers.js', () => providerService);

// Defaults to `false` so every existing test (none of which seeds a
// structurally-derived-preset record) keeps exercising the plain write path.
const providerGraph = vi.hoisted(() => ({ providerGraphEnabled: vi.fn(() => false) }));
vi.mock('./provider/providerGraph.js', () => providerGraph);

// Dynamically imported only on the derived-preset path (`applyHarnessCatalog`)
// — see `services/provider/providerGraph.js` "Import scoping" precedent.
const providerServices = vi.hoisted(() => ({
  refreshServiceCatalog: vi.fn(async () => ({ service: { catalog: { state: 'known', models: [] } } })),
}));
vi.mock('./provider/providerServices.js', () => providerServices);

vi.mock('../lib/grokUnifiedRuntime.js', async (importOriginal) => ({
  ...(await importOriginal()),
  managedGrokCommand: () => '/example/managed/grok',
  grokUnifiedTarget: () => 'macos-aarch64',
}));

import { prepareCliSpawn } from '../lib/bufferedSpawn.js';
import {
  __resetLatestVersionCache,
  getLatestPublishedVersion,
  harnessCatalogRuntime,
  listHarnesses,
  refreshHarnessModels,
  usesHarnessCatalog,
} from './harnesses.js';
import { __resetRuntimeStatusCache } from './provider/providerRuntimeInstaller.js';

const OPENCODE_MODELS = 'opencode/big-pickle\nopencode/mimo-v2.5-free\n';

// PATH resolution is injected too, so these never depend on what is actually
// installed on the machine running the suite.
const found = { findCommand: async (command) => `/example/${command}` };

// A plain wrapper (harness catalog), a gateway-backed one, and a local-runtime
// one — the three classes the refresh has to tell apart.
const providers = {
  'opencode-zen-cli': { id: 'opencode-zen-cli', name: 'OpenCode Zen CLI', type: 'cli', command: 'opencode', enabled: true, models: ['opencode/stale'], defaultModel: 'opencode/stale' },
  'opencode-zen-tui': { id: 'opencode-zen-tui', name: 'OpenCode Zen TUI', type: 'tui', command: 'opencode', enabled: false, models: [], defaultModel: null },
  'opencode-openrouter': { id: 'opencode-openrouter', name: 'OpenCode OpenRouter', type: 'cli', command: 'opencode', enabled: true, gatewayBacked: 'openrouter', models: ['openrouter/auto'], defaultModel: 'openrouter/auto' },
  'opencode-ollama': { id: 'opencode-ollama', name: 'OpenCode Ollama', type: 'cli', command: 'opencode', enabled: false, ollamaBacked: true, models: ['ollama/qwen'], defaultModel: 'ollama/qwen' },
  'claude-code': { id: 'claude-code', name: 'Claude Code CLI', type: 'cli', command: 'claude', enabled: true, models: [] },
};

beforeEach(() => {
  __resetRuntimeStatusCache();
  __resetLatestVersionCache();
  providerService.listProviders.mockResolvedValue(Object.values(providers));
  providerService.updateProvider.mockClear();
  opencodeCatalog.primeOpencodeCatalogCache.mockClear();
  providerGraph.providerGraphEnabled.mockReturnValue(false);
  providerServices.refreshServiceCatalog.mockClear();
  providerServices.refreshServiceCatalog.mockResolvedValue({ service: { catalog: { state: 'known', models: [] } } });
});

// `usesHarnessCatalog` keys on the ABSENCE of a backend marker, so the class it
// names grows whenever an un-marked provider is seeded. This is the gate that
// makes that growth deliberate: it walks the shipped catalog and states exactly
// which records a "Refresh models" click may rewrite. Adding a provider here is
// a decision; arriving here by accident is the bug — a refresh would replace a
// working `models` list with ids that record's own backend cannot resolve.
describe('the shipped records a harness refresh may rewrite', () => {
  it('is exactly this list', async () => {
    const seed = JSON.parse(
      await import('node:fs').then(({ readFileSync }) => readFileSync(
        new URL('../../data.reference/providers.json', import.meta.url), 'utf8',
      )),
    );
    // The PRODUCTION predicate, not a transcription of it: this list is the
    // set a refresh may rewrite, so a widening of `harnessCatalogRuntime` has
    // to move it here on purpose (#7505 widened it from an `opencode` literal).
    const rewritable = Object.values(seed.providers)
      .filter((provider) => harnessCatalogRuntime(provider))
      .map((provider) => provider.id)
      .sort();

    expect(rewritable).toEqual([
      // The harnesses that can enumerate their own models, crossed with the
      // wrappers that run those models natively. Every OpenCode wrapper pointed
      // at a local daemon or a hosted gateway is correctly absent — and so is
      // `openchamber-cli`, whose `models` subcommand prints its runtime's
      // SETTINGS rather than a catalog, so its row declares no `modelsArgs`.
      'antigravity-cli', 'antigravity-tui',
      // Codex has no `modelsArgs` — its lister is the `listModels` hook that
      // drives `codex app-server`'s JSON-RPC handshake instead (#8497). Its
      // `-ollama`/`-lmstudio` siblings carry a local-runtime marker and stay
      // correctly absent.
      'codex', 'codex-tui',
      'cursor-cli', 'cursor-tui',
      'grok-cli', 'grok-tui',
      // Kilo serves whatever the user's own `/connect` credentials reach, which
      // is exactly what `kilo models` prints — no backend marker, so a refresh
      // is correct here.
      'kilo-cli', 'kilo-tui',
      'opencode-zen-cli', 'opencode-zen-tui',
      'pi-cli', 'pi-tui',
    ]);
  });
});

describe('usesHarnessCatalog', () => {
  it('is true only for a wrapper with no local runtime and no gateway', () => {
    expect(usesHarnessCatalog(providers['opencode-zen-cli'])).toBe(true);
    // A gateway wrapper serves `openrouter/*`; a local one serves `ollama/*`.
    // Neither id ever appears in `opencode models`, so overwriting their lists
    // would point them at models their own config cannot resolve.
    expect(usesHarnessCatalog(providers['opencode-openrouter'])).toBe(false);
    expect(usesHarnessCatalog(providers['opencode-ollama'])).toBe(false);
  });

  it('reads the legacy per-gateway boolean, so old records need no migration', () => {
    expect(usesHarnessCatalog({ command: 'opencode', orcarouterBacked: true })).toBe(false);
  });

  // The `*Backed` markers are only ever written by PortOS's own editor, so a
  // hand-written config declaring its own provider entry is invisible to them —
  // and a refresh would replace its curated list with ids that config cannot
  // resolve. A declared provider entry IS the backend marker for those records.
  it('is false for a record that hand-declares its own OpenCode provider entry', () => {
    expect(usesHarnessCatalog({
      command: 'opencode',
      envVars: { OPENCODE_CONFIG_CONTENT: '{"provider":{"myco":{"npm":"@ai-sdk/openai-compatible"}}}' },
    })).toBe(false);
  });

  it('stays true for the seeded Zen shape and for an unparseable config', () => {
    // The seeds ship a posture and nothing else.
    expect(usesHarnessCatalog({
      command: 'opencode',
      envVars: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' },
    })).toBe(true);
    // OpenCode cannot read a broken config either, so it declares nothing.
    expect(usesHarnessCatalog({ command: 'opencode', envVars: { OPENCODE_CONFIG_CONTENT: '{not json' } })).toBe(true);
  });
});

describe('getLatestPublishedVersion', () => {
  // `npm` is a `.cmd` shim on Windows and `execFile` under `shell: false`
  // targets the literal string with no PATHEXT search, so a bare 'npm' never
  // runs there — `latestVersion` would be permanently null and the staleness
  // detection this page exists for silently dead.
  it('spawns npm through the Windows-safe launcher', async () => {
    const run = vi.fn(async () => '1.19.0');

    expect(await getLatestPublishedVersion('opencode-ai', { run })).toBe('1.19.0');

    const [command, args] = run.mock.calls[0];
    expect(prepareCliSpawn('npm', ['view', 'opencode-ai', 'version'])).toEqual({ command, args });
  });

  it('writes no ~/.npm/_logs debug file, whatever the ambient npm config', async () => {
    // The Vitest config already exports logs_max 0 to workers; replace it so only the probe can supply it.
    vi.stubEnv('npm_config_logs_max', '10');
    try {
      const run = vi.fn(async () => '1.19.0');
      await getLatestPublishedVersion('opencode-ai', { run, fresh: true });
      expect(run.mock.calls[0][2].env.npm_config_logs_max).toBe('0');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // `null` is NOT-KNOWN. Caching it would freeze a transient network blip in
  // for the full TTL and paint every harness as version-unknown.
  it('answers null without caching when the registry could not be read', async () => {
    const run = vi.fn(async () => null);

    expect(await getLatestPublishedVersion('opencode-ai', { run })).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('listHarnesses', () => {
  // Every child-process and registry boundary is injected: nothing here spawns
  // a real CLI or reaches npm.
  const deps = () => ({
    findCommand: async (command) => (command === 'opencode' || command === 'npm' ? `/example/${command}` : null),
    probeCommand: async () => '1.18.27',
    run: async () => '9.9.9',
  });

  it('links each harness to the providers that launch it', async () => {
    const rows = await listHarnesses(deps());
    const opencode = rows.find((row) => row.id === 'opencode');

    expect(opencode.providers.map((provider) => provider.id).sort()).toEqual([
      'opencode-ollama', 'opencode-openrouter', 'opencode-zen-cli', 'opencode-zen-tui',
    ]);
    // The Claude wrapper launches `claude`, so it must not appear here.
    expect(opencode.providers.some((provider) => provider.id === 'claude-code')).toBe(false);
    expect(opencode.providers.find((p) => p.id === 'opencode-zen-cli').usesHarnessCatalog).toBe(true);
    expect(opencode.providers.find((p) => p.id === 'opencode-ollama').usesHarnessCatalog).toBe(false);
  });

  it('compares the managed Grok executable with its native release feed', async () => {
    const run = vi.fn();
    const fetchImpl = vi.fn(async (url) => new Response(url.endsWith('/latest') ? '2.0.6' : 'a'.repeat(64)));
    const rows = await listHarnesses({
      findCommand: async (command) => command === 'grok' ? '/example/managed/grok' : null,
      probeCommand: async () => 'grok 2.0.5 (abc, public 1.0.96) [unified]',
      run, fetchImpl, fresh: true,
    });
    expect(rows.find(({ id }) => id === 'grok')).toMatchObject({
      installed: true, managedGrok: true, version: '2.0.5', latestVersion: '2.0.6',
      latestVersionSource: 'grok-unified', updateAvailable: true,
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://x.ai/cli/unified/latest', 'https://x.ai/cli/unified/agent-host-2.0.6-macos-aarch64.sha256',
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  describe('a Homebrew-managed copy', () => {
    const brewDeps = (publishedByBrew) => ({
      findCommand: async (command) => (command === 'codex' ? '/example/Caskroom/codex/0.166.0/bin/codex' : command === 'npm' ? '/example/npm' : null),
      probeCommand: async () => 'codex-cli 0.166.0',
      run: async () => '0.167.0',
      fresh: true,
      fetchImpl: async () => (publishedByBrew
        ? new Response(JSON.stringify({ version: publishedByBrew }))
        : new Response('{}', { status: 404 })),
    });
    const codexRow = async (published) => (await listHarnesses(brewDeps(published))).find((row) => row.id === 'codex');

    // The updater runs `brew upgrade`, so an npm release Homebrew lacks is an
    // update it cannot perform, and alerting on it never clears.
    it('offers no update until Homebrew publishes one, and names the npm release', async () => {
      const row = await codexRow('0.166.0');

      expect(row).toMatchObject({ latestVersion: '0.166.0', latestVersionSource: 'homebrew', npmAheadVersion: '0.167.0', updateAvailable: false });
      expect(row.installChannel).toEqual({ manager: 'homebrew', kind: 'cask', name: 'codex', thirdPartyTap: false });
      expect(JSON.stringify(row)).not.toContain('/example/');
    });

    it('offers the update once Homebrew has it', async () => {
      expect(await codexRow('0.167.0,build1')).toMatchObject({ latestVersion: '0.167.0', npmAheadVersion: null, updateAvailable: true });
    });

    // The cache is keyed by package name, and homebrew-core can publish a
    // different formula under a tap formula's name.
    it('ignores a cached core answer after the same name moves to a third-party tap', async () => {
      const root = mkdtempSync(join(tmpdir(), 'portos-brew-'));
      try {
        const keg = join(root, 'Cellar', 'codex', '0.166.0');
        const executable = join(keg, 'bin', 'codex');
        mkdirSync(join(keg, 'bin'), { recursive: true });
        writeFileSync(executable, '');
        const installFrom = (tap) => writeFileSync(join(keg, 'INSTALL_RECEIPT.json'), JSON.stringify({ source: { tap } }));
        const read = async (fresh) => (await listHarnesses({
          ...brewDeps(null),
          fresh,
          findCommand: async (command) => (command === 'codex' ? executable : command === 'npm' ? '/example/npm' : null),
          fetchImpl: async () => new Response(JSON.stringify({ versions: { stable: '0.166.0' } })),
        })).find((row) => row.id === 'codex');

        installFrom('homebrew/core');
        expect(await read(true)).toMatchObject({ latestVersionSource: 'homebrew', updateAvailable: false });

        installFrom('example/tap');
        // An ordinary read: only the install was re-probed, so the core answer is still cached.
        __resetRuntimeStatusCache();
        expect(await read(false)).toMatchObject({ latestVersion: '0.167.0', latestVersionSource: 'npm', updateAvailable: true });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('falls back to npm for a package Homebrew cannot describe', async () => {
      expect(await codexRow(null)).toMatchObject({ latestVersion: '0.167.0', latestVersionSource: 'npm', npmAheadVersion: null, updateAvailable: true });
    });
  });

  it('never publishes a resolved executable path', async () => {
    // A global bin directory embeds the host account name.
    expect(JSON.stringify(await listHarnesses(deps()))).not.toContain('/example/');
  });

  // `providerRuntimeKey` answers "does the BARE binary resolve on PortOS's
  // PATH?" — which is not the question for a record that pins its own path or
  // its own PATH. Attributing those here would inflate the removal warning and
  // let a refresh rewrite them from a catalog a different binary printed.
  it('does not claim a provider that pins its own path or PATH', async () => {
    providerService.listProviders.mockResolvedValue(Object.values({
      pathed: { id: 'pathed', type: 'cli', command: '/opt/tools/opencode', name: 'Pathed' },
      envd: { id: 'envd', type: 'cli', command: 'opencode', name: 'Own PATH', envVars: { PATH: '/opt/tools' } },
      plain: { id: 'plain', type: 'cli', command: 'opencode', name: 'Plain' },
    }));

    const opencode = (await listHarnesses(deps())).find((row) => row.id === 'opencode');

    expect(opencode.providers.map((provider) => provider.id)).toEqual(['plain']);
  });
});

describe('refreshHarnessModels', () => {
  // An npm-installed harness is a `.cmd` shim on Windows, which `execFile`
  // under `shell: false` refuses outright — probing the bare name would answer
  // nothing and tell a signed-in user to go sign in.
  it('probes the RESOLVED executable, the way the version probe does', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));

    await refreshHarnessModels('opencode', { run, ...found });

    expect(run).toHaveBeenCalledWith('/example/opencode', ['models'], expect.anything());
  });

  // `opencode models` prints from an on-disk catalog OpenCode refreshes on its
  // own, silently and — on a host whose IPv6 default route goes nowhere — not at
  // all. Without this step the button re-reads a catalog frozen weeks ago and
  // still reports success, so a model another machine already lists never
  // appears here.
  it('primes the OpenCode catalog before probing, and only for OpenCode', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));

    await refreshHarnessModels('opencode', { run, ...found });
    expect(opencodeCatalog.primeOpencodeCatalogCache).toHaveBeenCalledTimes(1);

    // Every other harness enumerates its models live; there is no file to prime,
    // and reaching for OpenCode's would be writing a cache nothing here reads.
    await refreshHarnessModels('grok', {
      run: async (command, args) => (args[0] === 'models' ? 'Available models:\n  - grok-4.5\n' : 'grok 1.0.13'),
      ...found,
    });
    expect(opencodeCatalog.primeOpencodeCatalogCache).toHaveBeenCalledTimes(1);
  });

  // The credential comes from the records the refresh will WRITE, so BOTH
  // buttons (the provider card's and the Harnesses page's) probe under it. A
  // bootstrapped harness reaches its binary through that CLI and need not be on
  // PATH at all, which is why the "not installed" refusal steps aside.
  it('probes under the credential its write targets share, even when the harness is not on PATH', async () => {
    const run = vi.fn(async (command, args) => (args.includes('models') ? OPENCODE_MODELS : ''));
    const bootstrap = { command: 'token-cli', args: ['run'], harnessId: 'opencode-harness', argsSeparator: '--' };
    providerService.listProviders.mockResolvedValue([
      { id: 'boot-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: bootstrap },
      { id: 'boot-tui', type: 'tui', command: 'opencode', models: [], credentialBootstrap: { ...bootstrap } },
    ]);

    const result = await refreshHarnessModels('opencode', { run, findCommand: async () => null });

    expect(result.ok).toBe(true);
    expect(run).toHaveBeenCalledWith('token-cli', ['run', 'opencode-harness', '--', 'models'], expect.anything());
  });

  // Catches the AMBIENT account's catalog being written onto a credentialed
  // record — what a single bare probe did whenever the targets disagreed, which
  // on a stock install is always (the shipped OpenCode Zen pair carries none).
  it('probes once per credential and keeps each bucket’s catalog to its own records', async () => {
    const run = vi.fn(async (command, args) => {
      if (!args.includes('models')) return '1.18.27';
      return command === 'token-cli' ? 'opencode/private-a\n' : OPENCODE_MODELS;
    });
    providerService.listProviders.mockResolvedValue([
      { id: 'boot-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: { command: 'token-cli' } },
      { id: 'plain-cli', type: 'cli', command: 'opencode', models: [] },
    ]);

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(run).toHaveBeenCalledWith('token-cli', ['opencode', 'models'], expect.anything());
    expect(run).toHaveBeenCalledWith('/example/opencode', ['models'], expect.anything());
    expect(result.updated.sort()).toEqual(['boot-cli', 'plain-cli']);
    // The credentialed record gets ONLY what its own credential listed.
    expect(providerService.updateProvider).toHaveBeenCalledWith('boot-cli',
      expect.objectContaining({ models: ['opencode/private-a'] }));
    expect(providerService.updateProvider).toHaveBeenCalledWith('plain-cli',
      expect.objectContaining({ models: ['opencode/big-pickle', 'opencode/mimo-v2.5-free'] }));
  });

  // Catches the service-catalog refresh wedging the provider-graph queue: it
  // holds that queue while probing, and any record write here awaits a graph
  // reconcile queued behind it — the button spun forever and every later
  // graph operation hung until a restart.
  it('probeOnly lists the models and writes no provider record', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      { id: 'plain-cli', type: 'cli', command: 'opencode', models: [] },
    ]);

    const result = await refreshHarnessModels('opencode', { run, probeOnly: true, ...found });

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(['opencode/big-pickle', 'opencode/mimo-v2.5-free']);
    expect(providerService.updateProvider).not.toHaveBeenCalled();
  });

  // Catches a card's button spawning an unrelated record's bootstrap CLI —
  // minting a credential and hitting its proxy on a click not about it.
  it('probes only the clicked record’s bucket when scoped by providerId', async () => {
    const run = vi.fn(async (command, args) => (args.includes('models') ? `opencode/from-${command}\n` : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      { id: 'boot-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: { command: 'token-cli' } },
      { id: 'plain-cli', type: 'cli', command: 'opencode', models: [] },
    ]);

    const result = await refreshHarnessModels('opencode', { run, providerId: 'plain-cli', ...found });

    expect(result.updated).toEqual(['plain-cli']);
    expect(run).not.toHaveBeenCalledWith('token-cli', expect.anything(), expect.anything());
  });

  // Two accounts: neither may be refreshed from the other's catalog.
  it('probes each distinct bootstrap separately', async () => {
    const run = vi.fn(async (command, args) => (args.includes('models') ? `opencode/from-${command}\n` : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      { id: 'a-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: { command: 'token-a' } },
      { id: 'b-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: { command: 'token-b' } },
    ]);

    await refreshHarnessModels('opencode', { run, findCommand: async () => null });

    expect(providerService.updateProvider).toHaveBeenCalledWith('a-cli',
      expect.objectContaining({ models: ['opencode/from-token-a'] }));
    expect(providerService.updateProvider).toHaveBeenCalledWith('b-cli',
      expect.objectContaining({ models: ['opencode/from-token-b'] }));
  });

  // Catches a bucket that answered nothing reading as a clean success for the
  // records it was supposed to write.
  it('reports the failing bucket’s reason on a partial success', async () => {
    const run = vi.fn(async (command, args) => {
      if (!args.includes('models')) return '1.18.27';
      return command === 'token-cli' ? '' : OPENCODE_MODELS;
    });
    providerService.listProviders.mockResolvedValue([
      { id: 'boot-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: { command: 'token-cli' } },
      { id: 'plain-cli', type: 'cli', command: 'opencode', models: [] },
    ]);

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(result.ok).toBe(true);
    expect(result.updated).toEqual(['plain-cli']);
    expect(result.reason).toContain('token-cli opencode models');
    // Nothing to sign into by hand — a bootstrap CLI mints its own credential.
    expect(result.reason).not.toContain('Sign in');
  });

  // The credentialed records reach their harness through the bootstrap CLI, so
  // a missing binary is the bare bucket's refusal alone.
  it('keeps a missing binary from failing the credentialed bucket', async () => {
    const run = vi.fn(async (command, args) => {
      if (!args.includes('models')) return null; // version probe: not installed
      return 'opencode/private-a\n';
    });
    providerService.listProviders.mockResolvedValue([
      { id: 'boot-cli', type: 'cli', command: 'opencode', models: [], credentialBootstrap: { command: 'token-cli' } },
      { id: 'plain-cli', type: 'cli', command: 'opencode', models: [] },
    ]);

    const result = await refreshHarnessModels('opencode', { run, findCommand: async () => null });

    expect(result.updated).toEqual(['boot-cli']);
    expect(result.reason).toContain('is not installed on this host');
    expect(run).not.toHaveBeenCalledWith('opencode', ['models'], expect.anything());
  });

  afterEach(() => vi.unstubAllEnvs());

  it('writes the harness catalog only to providers that draw from it', async () => {
    vi.stubEnv('HOME', '/example/home');
    vi.stubEnv('PRIVACY_VAULT_KEY', 'example-vault');
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(['opencode/big-pickle', 'opencode/mimo-v2.5-free']);
    const [, , { env }] = run.mock.calls.find(([, args]) => args.includes('models'));
    expect(env.HOME).toBe('/example/home');
    expect(env).not.toHaveProperty('PRIVACY_VAULT_KEY');
    expect(result.updated.sort()).toEqual(['opencode-zen-cli', 'opencode-zen-tui']);
    expect(providerService.updateProvider).toHaveBeenCalledTimes(2);
    for (const [, patch] of providerService.updateProvider.mock.calls) {
      expect(patch.models).toEqual(['opencode/big-pickle', 'opencode/mimo-v2.5-free']);
    }
  });

  it('repoints a default model the harness no longer lists, and keeps one it does', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));
    providerService.listProviders.mockResolvedValue(Object.values({
      stale: { id: 'stale', type: 'cli', command: 'opencode', models: [], defaultModel: 'opencode/gone' },
      kept: { id: 'kept', type: 'cli', command: 'opencode', models: [], defaultModel: 'opencode/mimo-v2.5-free' },
    }));

    await refreshHarnessModels('opencode', { run, ...found });

    const patches = Object.fromEntries(providerService.updateProvider.mock.calls);
    // A pin the refresh orphaned would leave the record requesting a model its
    // own picker no longer shows.
    expect(patches.stale.defaultModel).toBe('opencode/big-pickle');
    expect(patches.kept.defaultModel).toBe('opencode/mimo-v2.5-free');
  });

  // A `*-configured-default` is the "send no --model" marker, not a model the
  // vendor will ever print. Dropping it silently repins the wrapper onto a
  // concrete model AND removes the option from the editor's picker, which is
  // rendered from this same list — so the refresh would be unrecoverable in the UI.
  it('preserves a configured-default sentinel the harness will never list', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models'
      ? 'Available models:\n  * grok-4.6 (default)\n  - grok-4.5\n'
      : 'grok 1.0.13'));
    providerService.listProviders.mockResolvedValue([{
      id: 'grok-cli',
      type: 'cli',
      command: 'grok',
      models: ['grok-configured-default'],
      defaultModel: 'grok-configured-default',
    }]);

    const result = await refreshHarnessModels('grok', { run, ...found });

    expect(result.ok).toBe(true);
    const [, patch] = providerService.updateProvider.mock.calls[0];
    expect(patch.models).toEqual(['grok-configured-default', 'grok-4.6', 'grok-4.5']);
    // The pin survives, so the provider keeps sending no `--model` at all.
    expect(patch.defaultModel).toBe('grok-configured-default');
  });

  // `opencode models` prints every namespace the local OpenCode is signed into,
  // not just `opencode/*`. Writing an `anthropic/*` id into a record named
  // "OpenCode Zen CLI" whose key field is OPENCODE_API_KEY would offer the user
  // a model that bills a different account.
  it('holds a record to its own namespace scope', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models'
      ? 'opencode/big-pickle\nanthropic/claude-opus-5\nopencode/mimo-v2.5-free\n'
      : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      { id: 'opencode-zen-cli', type: 'cli', command: 'opencode', models: ['opencode/stale'], defaultModel: 'opencode/stale' },
    ]);

    await refreshHarnessModels('opencode', { run, ...found });

    const [, patch] = providerService.updateProvider.mock.calls[0];
    expect(patch.models).toEqual(['opencode/big-pickle', 'opencode/mimo-v2.5-free']);
  });

  it('leaves a record alone when nothing in its namespace came back', async () => {
    // Blanking a working list on "the harness stopped listing your vendor" is
    // the same bad trade as blanking it on an empty probe.
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? 'anthropic/claude-opus-5\n' : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      { id: 'opencode-zen-cli', type: 'cli', command: 'opencode', models: ['opencode/stale'], defaultModel: 'opencode/stale' },
    ]);

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(result.ok).toBe(true);
    expect(result.updated).toEqual([]);
    expect(providerService.updateProvider).not.toHaveBeenCalled();
  });

  // A harness whose ids are bare (agy, grok, cursor) has no namespace to hold.
  it('applies no scope filter to a harness with bare model ids', async () => {
    const run = vi.fn(async (command, args) => (args[0] === 'models'
      ? 'Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\n'
      : '1.1.25'));
    providerService.listProviders.mockResolvedValue([
      { id: 'antigravity-cli', type: 'cli', command: 'agy', models: ['gemini-3.7-flash-high'], defaultModel: 'gemini-3.7-flash-high' },
    ]);

    await refreshHarnessModels('agy', { run, ...found });

    const [, patch] = providerService.updateProvider.mock.calls[0];
    expect(patch.models).toEqual(['gemini-3.8-flash-high']);
  });

  it('refuses an empty probe rather than blanking every picker', async () => {
    // A signed-out CLI or a changed output shape both parse to nothing. Writing
    // that through would erase working model lists on a guess.
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? '' : '1.18.27'));

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no models/i);
    expect(providerService.updateProvider).not.toHaveBeenCalled();
  });

  it('refuses a harness that cannot list models, without spawning it', async () => {
    const run = vi.fn(async () => '2.1.259 (Claude Code)');

    const result = await refreshHarnessModels('claude', { run, ...found });

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no command for listing/i);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses an uninstalled harness and an unknown id', async () => {
    // The version probe answering `null` is "cannot run this binary".
    const missing = await refreshHarnessModels('opencode', { run: vi.fn(async () => null), ...found });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toMatch(/not installed/i);

    expect((await refreshHarnessModels('not-a-harness')).ok).toBe(false);
  });

  // Codex has no `models` subcommand — its row declares `listModels` instead,
  // which drives `codex app-server`'s JSON-RPC handshake (#8497). Injected here
  // so the suite never spawns a real process.
  describe('a harness whose row declares listModels (Codex)', () => {
    it('lists through the injected hook instead of modelsArgs, with bare ids and no namespace filter', async () => {
      providerService.listProviders.mockResolvedValue([
        { id: 'codex', type: 'cli', command: 'codex', models: ['gpt-5.6-terra'], defaultModel: 'gpt-5.6-terra' },
      ]);
      const listModels = vi.fn(async ({ probeAs, resolvedCommand, timeoutMs }) => {
        expect(probeAs).toBe(null);
        expect(resolvedCommand).toBe('/example/codex');
        expect(timeoutMs).toBeGreaterThan(0);
        return ['gpt-6-astra', 'gpt-6-sol'];
      });

      const result = await refreshHarnessModels('codex', { run: vi.fn(async () => '0.50.0'), listModels, ...found });

      expect(result.ok).toBe(true);
      expect(result.models).toEqual(['gpt-6-astra', 'gpt-6-sol']);
      expect(result.updated).toEqual(['codex']);
      expect(listModels).toHaveBeenCalledTimes(1);
      const [, patch] = providerService.updateProvider.mock.calls[0];
      expect(patch.models).toEqual(['gpt-6-astra', 'gpt-6-sol']);
    });

    it('surfaces the hook’s own failure as this bucket’s reason', async () => {
      providerService.listProviders.mockResolvedValue([
        { id: 'codex', type: 'cli', command: 'codex', models: [], defaultModel: null },
      ]);
      const listModels = vi.fn(async () => {
        throw new Error("'codex app-server' exited prematurely with code 1");
      });

      const result = await refreshHarnessModels('codex', { run: vi.fn(async () => '0.50.0'), listModels, ...found });

      expect(result.ok).toBe(false);
      expect(result.reason).toContain('exited prematurely');
      expect(providerService.updateProvider).not.toHaveBeenCalled();
    });

    it('still refuses with no lister when neither modelsArgs nor listModels is supplied', async () => {
      // Claude Code's row declares neither — unaffected by adding Codex's hook.
      const result = await refreshHarnessModels('claude', { run: vi.fn(async () => '2.1.259'), ...found });
      expect(result.ok).toBe(false);
      expect(result.noLister).toBe(true);
    });
  });
});

// A DERIVED preset's `models` IS its service's catalog narrowed (#7565): the
// Harnesses page's bulk refresh has no single record to special-case the way
// the provider card's own button does, so `applyHarnessCatalog` must skip the
// raw write itself and refresh the service instead (#8497).
describe('applyHarnessCatalog — derived presets', () => {
  const derivedPreset = (overrides) => ({
    type: 'cli', command: 'opencode', models: [], harnessId: 'opencode', method: 'cli', serviceId: 'opencode-zen', ...overrides,
  });

  it('never PATCHes a derived preset directly — refreshes its service catalog with the already-fetched models', async () => {
    providerGraph.providerGraphEnabled.mockReturnValue(true);
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));
    providerService.listProviders.mockResolvedValue([derivedPreset({ id: 'opencode-zen-derived' })]);

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(result.ok).toBe(true);
    expect(providerService.updateProvider).not.toHaveBeenCalled();
    expect(providerServices.refreshServiceCatalog).toHaveBeenCalledTimes(1);
    const [serviceId, deps] = providerServices.refreshServiceCatalog.mock.calls[0];
    expect(serviceId).toBe('opencode-zen');
    // The injected `harnessModels` answers with the catalog THIS call already
    // fetched — the service refresh must not re-spawn the CLI (which would
    // also recurse straight back into `refreshHarnessModels`).
    await expect(deps.harnessModels()).resolves.toEqual({
      ok: true, models: ['opencode/big-pickle', 'opencode/mimo-v2.5-free'],
    });
    expect(result.updated).toEqual(['opencode-zen-derived']);
  });

  it('refreshes one service once even when several of its presets share it', async () => {
    providerGraph.providerGraphEnabled.mockReturnValue(true);
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      derivedPreset({ id: 'preset-a', method: 'cli' }),
      derivedPreset({ id: 'preset-b', type: 'tui', method: 'tui' }),
    ]);

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(providerServices.refreshServiceCatalog).toHaveBeenCalledTimes(1);
    expect(result.updated.sort()).toEqual(['preset-a', 'preset-b']);
  });

  it('does not report a service as updated when its catalog refresh failed', async () => {
    providerGraph.providerGraphEnabled.mockReturnValue(true);
    providerServices.refreshServiceCatalog.mockResolvedValue({ service: { catalog: { state: 'failed', error: 'boom' } } });
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));
    providerService.listProviders.mockResolvedValue([derivedPreset({ id: 'preset-a' })]);

    const result = await refreshHarnessModels('opencode', { run, ...found });

    expect(result.updated).toEqual([]);
  });

  it('falls back to the plain write when the provider graph is disabled', async () => {
    // No live graph means no service behind the record to refresh — the shape
    // alone is not enough; write it directly, same as before this change.
    providerGraph.providerGraphEnabled.mockReturnValue(false);
    const run = vi.fn(async (command, args) => (args[0] === 'models' ? OPENCODE_MODELS : '1.18.27'));
    providerService.listProviders.mockResolvedValue([
      derivedPreset({ id: 'preset-a', models: ['opencode/stale'], defaultModel: 'opencode/stale' }),
    ]);

    await refreshHarnessModels('opencode', { run, ...found });

    expect(providerServices.refreshServiceCatalog).not.toHaveBeenCalled();
    expect(providerService.updateProvider).toHaveBeenCalledWith('preset-a', expect.objectContaining({
      models: ['opencode/big-pickle', 'opencode/mimo-v2.5-free'],
    }));
  });
});
