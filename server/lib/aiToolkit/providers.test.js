import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { fileURLToPath } from 'node:url';
import { createProviderService, isOllamaBackedProvider } from './providers.js';
import { CODEX_SHIPPED_MODELS, withCodexShippedModels } from './internal/codexShippedModels.js';

// Temp dir, NOT a cwd-rooted one — see providerStatus.test.js (#3823).
let TEST_DATA_DIR;

describe('Provider Service', () => {
  let providerService;

  beforeEach(async () => {
    TEST_DATA_DIR = await mkdtemp(join(tmpdir(), 'portos-providers-'));

    providerService = createProviderService({
      dataDir: TEST_DATA_DIR,
      providersFile: 'providers.json'
    });
  });

  afterEach(async () => {
    if (TEST_DATA_DIR) await rm(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('reloads source-linked speed selections, follows source edits and refuses missing routes', async () => {
    await providerService.createProvider({ id: 'codex-source', name: 'Codex source', type: 'cli', command: 'codex', enabled: true, models: ['alpha'], defaultModel: 'alpha' });
    await providerService.createProvider({ id: 'speed-selection', name: 'Fast requested', type: 'cli', command: 'codex', enabled: true, executionSourceProviderId: 'codex-source', executionOptions: { serviceTier: 'fast' } });
    const reload = createProviderService({ dataDir: TEST_DATA_DIR, providersFile: 'providers.json' });
    expect(await reload.getProviderById('speed-selection')).toMatchObject({ command: 'codex', executionOptions: { serviceTier: 'fast' }, executionSelectionOptions: { serviceTier: 'fast' } });
    expect((await reload.getProviderById('codex-source')).executionOptions).toBeUndefined();
    await reload.updateProvider('codex-source', { defaultModel: 'beta', enabled: false });
    expect(await reload.getProviderById('speed-selection')).toMatchObject({ defaultModel: 'beta', enabled: false });
    await expect(reload.updateProvider('speed-selection', { command: 'another' })).rejects.toThrow('source provider');
    await reload.deleteProvider('codex-source');
    expect(await reload.getProviderById('speed-selection')).toMatchObject({ enabled: false, unavailableReason: expect.any(String) });
  });

  it.each(['refreshProviderModels', 'refreshProviderModelsBatch'])('refreshes the source catalog through an execution selection with %s', async method => {
    await providerService.createProvider({ id: 'source', name: 'Source', type: 'api', enabled: true,
      endpoint: 'https://api.example.com/v1', models: ['old'], defaultModel: 'old' });
    await providerService.createProvider({ id: 'selection', name: 'Fast requested', type: 'api', enabled: true,
      executionSourceProviderId: 'source', executionOptions: { serviceTier: 'fast' }, models: ['old'] });
    const probe = vi.spyOn(providerService, '_refreshAPIProviderModels').mockResolvedValue(['new']);
    const refreshed = await providerService[method](method.endsWith('Batch') ? ['selection', 'source'] : 'selection');
    if (!method.endsWith('Batch')) expect(refreshed).toMatchObject({ id: 'selection', models: ['new'], executionSelectionOptions: { serviceTier: 'fast' } });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0][0].id).toBe('source');
    const reload = createProviderService({ dataDir: TEST_DATA_DIR, providersFile: 'providers.json' });
    expect(await reload.getProviderById('source')).toMatchObject({ models: ['new'] });
    expect(await reload.getProviderById('selection')).toMatchObject({ models: ['new'], executionSelectionOptions: { serviceTier: 'fast' } });
    const stored = JSON.parse(await readFile(join(TEST_DATA_DIR, 'providers.json'), 'utf8'));
    expect(stored.providers.selection.models).toEqual(['old']);
    await expect(reload.updateProvider('selection', { command: 'another' })).rejects.toThrow('source provider');
  });

  it('serializes overlapping provider mutations without losing either record', async () => {
    await Promise.all(['one', 'two', 'three'].map(id => providerService.createProvider({ id, name: id, type: 'api', enabled: true })));
    expect((await providerService.getAllProviders()).providers.map(provider => provider.id)).toEqual(expect.arrayContaining(['one', 'two', 'three']));
  });

  it.each(['refreshProviderModels', 'refreshProviderModelsBatch'])('allows edits during %s probes and preserves them when saving the catalog', async method => {
    await providerService.createProvider({ id: 'refreshable', name: 'Before', type: 'api', enabled: true, models: ['old'] });
    let releaseProbe;
    let enteredProbe;
    const entered = new Promise(resolve => { enteredProbe = resolve; });
    const probe = new Promise(resolve => { releaseProbe = resolve; });
    vi.spyOn(providerService, 'fetchProviderModelCatalog').mockImplementation(() => { enteredProbe(); return probe; });
    const refreshing = providerService[method](method.endsWith('Batch') ? ['refreshable'] : 'refreshable');
    await entered;
    try {
      await providerService.updateProvider('refreshable', { name: 'Edited during probe' });
      await providerService.setActiveProvider('refreshable');
    } finally {
      releaseProbe({ models: ['new'] });
    }
    await refreshing;
    const reload = createProviderService({ dataDir: TEST_DATA_DIR, providersFile: 'providers.json' });
    expect(await reload.getProviderById('refreshable')).toMatchObject({ name: 'Edited during probe', models: ['new'] });
    expect((await reload.getAllProviders()).activeProvider).toBe('refreshable');
  });

  it('shares provider settings across modes while preserving mode-specific launch settings and IDs', async () => {
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example-tui', providers: {
      example: {
        id: 'example', name: 'Example CLI', type: 'cli', command: 'example', enabled: false,
        models: ['a'], args: ['--print'], defaultModel: 'a', lightModel: 'cli-light',
        effort: 'high', fallbackProvider: 'remote', fallbackModel: 'fallback-a',
        temperature: 0.5, contextWindow: 64000,
        modelContextWindows: { a: 1024 },
      },
      'example-tui': {
        id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'example', enabled: true,
        models: ['b'], args: [], defaultModel: 'b', lightModel: 'tui-light', mediumModel: 'tui-medium',
        effort: 'low', fallbackProvider: 'tui-fallback', fallbackModel: 'fallback-b',
        temperature: 0.2, contextWindow: 32000,
        timeout: 600000, modelContextWindows: { b: 2048 },
      },
      remote: { id: 'remote', type: 'api', enabled: false, models: ['remote'] },
    } }));
    expect((await providerService.getProviderById('example')).enabled).toBe(true);
    // Existing pairs with two model configurations converge to the CLI's
    // settings. Runtime launch settings remain attached to their own mode.
    expect(await providerService.getProviderById('example')).toMatchObject({
      models: ['a', 'b'], mediumModel: 'tui-medium', modelContextWindows: { a: 1024, b: 2048 },
    });
    expect(await providerService.getProviderById('example-tui')).toMatchObject({
      models: ['a', 'b'],
      defaultModel: 'a',
      lightModel: 'cli-light',
      mediumModel: 'tui-medium',
      effort: 'high',
      fallbackProvider: 'remote',
      fallbackModel: 'fallback-a',
      temperature: 0.5, contextWindow: 64000,
      modelContextWindows: { a: 1024, b: 2048 },
      args: [], timeout: 600000,
    });
    expect((await providerService.getActiveProvider()).id).toBe('example-tui');
    await providerService.updateProvider('example-tui', {
      enabled: false,
      models: ['first', 'c'],
      args: ['--interactive'],
      defaultModel: 'c',
      lightModel: 'shared-light',
      mediumModel: 'shared-medium',
      effort: 'low',
      fallbackProvider: 'shared-fallback',
      fallbackModel: 'fallback-c',
      secretEnvVars: ['EXAMPLE_TOKEN'],
      ignoreUserConfig: true,
      temperature: 0.7,
      contextWindow: 32768,
    });
    expect(await providerService.getProviderById('example')).toMatchObject({
      enabled: false,
      models: ['first', 'c'],
      args: ['--print'],
      defaultModel: 'c',
      lightModel: 'shared-light',
      mediumModel: 'shared-medium',
      effort: 'low',
      fallbackProvider: 'shared-fallback',
      fallbackModel: 'fallback-c',
      secretEnvVars: ['EXAMPLE_TOKEN'],
      ignoreUserConfig: true,
      temperature: 0.7,
      contextWindow: 32768,
    });
    expect(await providerService.getProviderById('example-tui')).toMatchObject({
      enabled: false,
      models: ['first', 'c'],
      args: ['--interactive'],
      defaultModel: 'c',
      lightModel: 'shared-light',
      mediumModel: 'shared-medium',
      effort: 'low',
      fallbackProvider: 'shared-fallback',
      fallbackModel: 'fallback-c',
      secretEnvVars: ['EXAMPLE_TOKEN'],
      ignoreUserConfig: true,
      temperature: 0.7,
      contextWindow: 32768,
      timeout: 600000,
    });
    expect(await providerService.getProviderById('remote')).toMatchObject({ enabled: false, models: ['remote'] });
    const catalog = vi.spyOn(providerService, 'fetchProviderModelCatalog').mockResolvedValue({
      models: ['fresh'], contextWindows: { fresh: 8192 },
    });
    // The preset-card path is a single-provider refresh; its catalog and
    // context-window update are applied to both stored modes in one update.
    await providerService.refreshProviderModels('example-tui');
    expect((await providerService.getProviderById('example')).models).toEqual(['fresh']);
    expect((await providerService.getProviderById('example-tui')).models).toEqual(['fresh']);
    expect((await providerService.getProviderById('example')).modelContextWindows).toEqual({ fresh: 8192 });
    expect((await providerService.getProviderById('example-tui')).modelContextWindows).toEqual({ fresh: 8192 });
    await providerService.refreshProviderModelsBatch(['example-tui']);
    expect((await providerService.getProviderById('example')).models).toEqual(['fresh']);
    expect((await providerService.getProviderById('example-tui')).models).toEqual(['fresh']);
    catalog.mockRestore();
    await providerService.setActiveProvider('example');
    expect((await providerService.getActiveProvider()).type).toBe('cli');
    await providerService.deleteProvider('example-tui');
    expect(await providerService.getProviderById('example')).toBeNull();
    expect((await providerService.getActiveProvider()).id).toBe('remote');
  });

  it('creates both execution modes of one harness as a pair the toolkit already groups', async () => {
    // The point of a dual-mode create is not that two records exist — it is
    // that they satisfy the pairing rule, which is what makes the two modes ONE
    // provider for enablement, models and the mode pickers. Minting them with
    // any other id shape, or letting a grouped field differ, silently produces
    // two unrelated routes instead, and nothing would report it.
    const [cli, tui] = await providerService.createProviderModes({
      name: 'Example Agent',
      type: 'cli',
      command: 'example',
      enabled: false,
      modes: {
        cli: { args: ['--print'], headlessArgs: ['--quiet'] },
        tui: { args: ['--interactive'], tuiPromptDelayMs: 3000 },
      },
    });
    expect([cli.id, tui.id]).toEqual(['example-agent', 'example-agent-tui']);
    expect([cli.args, tui.args]).toEqual([['--print'], ['--interactive']]);
    expect(tui.tuiPromptDelayMs).toBe(3000);

    // Grouped: enabling either mode enables the harness.
    await providerService.updateProvider('example-agent-tui', { enabled: true });
    expect((await providerService.getProviderById('example-agent')).enabled).toBe(true);
  });

  it('derives a dual-mode pair from the CLI stem when the body was copied from a TUI record', async () => {
    const [cli, tui] = await providerService.createProviderModes({
      id: 'copied-agent-tui', name: 'Copied Agent TUI', type: 'tui', command: 'example', enabled: false,
      modes: { cli: {}, tui: {} },
    });
    expect([cli.id, cli.name, tui.id, tui.name]).toEqual(['copied-agent', 'Copied Agent', 'copied-agent-tui', 'Copied Agent TUI']);
  });

  it('completes an existing CLI record into a pair the toolkit groups, without re-entering its connection', async () => {
    // The whole point of minting from the STORED record: an install that
    // already has a lone CLI provider gets the sibling for free, and the two
    // records satisfy the pairing rule by construction rather than because the
    // user retyped the endpoint, key and env identically.
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example', providers: {
      example: {
        id: 'example', name: 'Example Agent', type: 'cli', command: 'example', enabled: true,
        args: ['--print'], headlessArgs: ['--quiet'], models: ['a'], defaultModel: 'a',
        endpoint: 'https://backend.example.com', apiKey: 'sk-test', envVars: { EXAMPLE_HOME: '/opt/example' },
      },
    } }));

    const tui = await providerService.createProviderTuiMode('example', { args: ['--interactive'] });
    expect(tui.id).toBe('example-tui');
    expect(tui.name).toBe('Example Agent TUI');
    expect(tui.args).toEqual(['--interactive']);
    // Every grouped field came across unchanged — that is what makes it groupable.
    expect(tui).toMatchObject({
      command: 'example',
      endpoint: 'https://backend.example.com',
      apiKey: 'sk-test',
      envVars: { EXAMPLE_HOME: '/opt/example' },
      enabled: true,
    });
    // The CLI's non-interactive argv did NOT — it is a flag list for a program
    // being driven without a terminal, and inheriting it would hand those flags
    // to a PTY launch.
    expect(tui.headlessArgs).toEqual([]);

    // The grouping CONSEQUENCE, not just "two records exist": disabling one
    // mode disables the harness, which only happens for a real pair.
    await providerService.updateProvider('example-tui', { enabled: false });
    expect((await providerService.getProviderById('example')).enabled).toBe(false);
  });

  it('refuses to derive a TUI mode from a record that is not a CLI, or from an id that does not exist', async () => {
    await providerService.createProvider({ name: 'Example TUI', id: 'example-tui', type: 'tui', command: 'example' });
    // The CLI id is the stem, so minting it from the TUI half is a rename.
    await expect(providerService.createProviderTuiMode('example-tui')).rejects.toThrow(/Only a CLI provider/);
    expect(await providerService.createProviderTuiMode('missing')).toBeNull();
  });

  it('refuses rather than suffixing when the sibling id is already taken', async () => {
    // Creation of a fresh pair can suffix the full set because it owns both
    // halves; here the CLI id is fixed, so a taken sibling id means something
    // else is standing there — and a `example-tui-2` would group with nothing.
    await providerService.createProvider({ name: 'Example Agent', id: 'example', type: 'cli', command: 'example' });
    await providerService.createProvider({ name: 'Unrelated', id: 'example-tui', type: 'tui', command: 'other' });
    await expect(providerService.createProviderTuiMode('example')).rejects.toThrow(/already exists/);
    expect((await providerService.getProviderById('example-tui')).command).toBe('other');
  });

  it('lands no half-made pair when the second record collides with an existing id', async () => {
    await providerService.createProvider({ name: 'Example Agent TUI', id: 'example-agent-tui', type: 'tui', command: 'example' });
    await expect(providerService.createProviderModes({
      name: 'Example Agent',
      type: 'cli',
      command: 'example',
      modes: { cli: {}, tui: {} },
    })).rejects.toThrow(/already exists/);
    // `loadProviders` hands back the WARM CACHE object, so a CLI half
    // materialized before the collision threw would stay visible to every
    // reader in the process even though nothing reached disk.
    expect(await providerService.getProviderById('example-agent')).toBeNull();
  });

  it('persists a credential bootstrap only while one is named, and drops the key on an explicit clear', async () => {
    const created = await providerService.createProvider({ name: 'Bootstrap CLI', type: 'cli', command: 'claude' });
    expect(created).not.toHaveProperty('credentialBootstrap');
    const bootstrap = { command: 'token-cli', args: ['run'] };
    expect((await providerService.updateProvider(created.id, { credentialBootstrap: bootstrap })).credentialBootstrap).toEqual(bootstrap);
    // The editor clears with an explicit `null` (absent = unchanged on a PATCH);
    // the stored record must read like one that never had a bootstrap.
    const cleared = await providerService.updateProvider(created.id, { credentialBootstrap: null });
    expect(cleared).not.toHaveProperty('credentialBootstrap');
    expect(await providerService.getProviderById(created.id)).not.toHaveProperty('credentialBootstrap');
  });

  it('does not pair CLI/TUI modes as one connection when they name DIFFERENT credential bootstraps', async () => {
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example-tui', providers: {
      example: { id: 'example', name: 'Example CLI', type: 'cli', command: 'example', enabled: false, models: ['a'], credentialBootstrap: { command: 'token-cli' } },
      'example-tui': { id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'example', enabled: true, models: ['b'], credentialBootstrap: { command: 'other-cli' } },
    } }));
    // Two credentials are two connections: nothing converges, and neither
    // enablement nor models unify across the two.
    expect((await providerService.getProviderById('example')).enabled).toBe(false);
    expect((await providerService.getProviderById('example')).credentialBootstrap).toEqual({ command: 'token-cli' });
    await providerService.updateProvider('example-tui', { models: ['c'] });
    expect((await providerService.getProviderById('example')).models).toEqual(['a']);
  });

  it('converges a pair that carries the bootstrap on only ONE mode', async () => {
    // The asymmetry the fan-out now prevents can still ARRIVE — a record
    // written before it, a hand-edited file, a restored backup — and the TUI
    // mode is what "Launch in Shell" spawns, so the load-time convergence
    // repairs it rather than leaving the card split and the launch bare.
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example', providers: {
      example: { id: 'example', name: 'Example CLI', type: 'cli', command: 'example', enabled: true, models: ['a'], credentialBootstrap: { command: 'token-cli', args: ['run'] } },
      'example-tui': { id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'example', enabled: true, models: ['a'] },
    } }));
    expect((await providerService.getProviderById('example-tui')).credentialBootstrap).toEqual({ command: 'token-cli', args: ['run'] });
  });

  it('fans a credential bootstrap out to the mode sibling, set and cleared', async () => {
    // Why the connection's auth has to reach the sibling: see
    // `sharedModeUpdates`. The TUI mode is what "Launch in Shell" spawns.
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example', providers: {
      example: { id: 'example', name: 'Example CLI', type: 'cli', command: 'example', enabled: true, models: ['a'], args: ['--print'] },
      'example-tui': { id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'example', enabled: true, models: ['a'], args: [] },
    } }));
    const bootstrap = { command: 'token-cli', args: ['run'] };
    await providerService.updateProvider('example', { credentialBootstrap: bootstrap });
    expect((await providerService.getProviderById('example-tui')).credentialBootstrap).toEqual(bootstrap);
    // Mode-specific argv still never crosses over.
    expect((await providerService.getProviderById('example-tui')).args).toEqual([]);
    // Cleared the same way it was set: the key is dropped on BOTH records, so
    // neither reads as a stored `null` the pairing test would treat as a
    // different value from the other's absent key.
    await providerService.updateProvider('example', { credentialBootstrap: null });
    expect(await providerService.getProviderById('example')).not.toHaveProperty('credentialBootstrap');
    expect(await providerService.getProviderById('example-tui')).not.toHaveProperty('credentialBootstrap');
  });

  it('fans the whole connection — endpoint, key and env — out to the mode sibling', async () => {
    // The editor opens the group's REPRESENTATIVE (the CLI mode) and edits the
    // connection there. Before the fan-out covered these three, the save left
    // the TUI record — the one "Launch in Shell" resolves its command line and
    // env from — on the old backend with the old key, and the disagreement
    // split the one card in two on the next load.
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example', providers: {
      example: { id: 'example', name: 'Example CLI', type: 'cli', command: 'example', enabled: true, models: ['a'], args: ['--print'], endpoint: 'https://old.example.com', apiKey: 'old-key', envVars: { BASE: 'old' } },
      'example-tui': { id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'example', enabled: true, models: ['a'], args: [], endpoint: 'https://old.example.com', apiKey: 'old-key', envVars: { BASE: 'old' } },
    } }));
    await providerService.updateProvider('example', {
      endpoint: 'https://new.example.com', apiKey: 'new-key', envVars: { BASE: 'new' },
    });
    const sibling = await providerService.getProviderById('example-tui');
    expect(sibling).toMatchObject({ endpoint: 'https://new.example.com', apiKey: 'new-key', envVars: { BASE: 'new' } });
    // Mode-specific argv still never crosses over.
    expect(sibling.args).toEqual([]);
    // Still ONE card after the edit: a fan-out that missed a pairing key would
    // leave the two disagreeing, and this catalog change would stop crossing.
    await providerService.updateProvider('example-tui', { models: ['b'] });
    expect((await providerService.getProviderById('example')).models).toEqual(['b']);
  });

  it('converges a pair whose connection landed on only ONE mode, and refuses when the two CONTRADICT', async () => {
    // An install that edited a unified card before the fan-out covered these
    // keys still carries the split; so does a hand-edited file or a restored
    // backup. The load-time repair fills what only one mode names — including
    // the two-key case a single-key projection could never see.
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'example', providers: {
      example: { id: 'example', name: 'Example CLI', type: 'cli', command: 'example', enabled: true, models: ['a'], endpoint: 'https://api.example.com', apiKey: 'k' },
      'example-tui': { id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'example', enabled: true, models: ['a'] },
      // Two connections that happen to share a command: they CONTRADICT on the
      // endpoint, so the key one of them names must not be handed to the other.
      other: { id: 'other', name: 'Other CLI', type: 'cli', command: 'other', enabled: true, models: ['a'], endpoint: 'https://one.example.com', apiKey: 'secret' },
      'other-tui': { id: 'other-tui', name: 'Other TUI', type: 'tui', command: 'other', enabled: true, models: ['a'], endpoint: 'https://two.example.com' },
      // DISJOINT halves contradict nowhere — no key is named twice — but each
      // mode is the sole namer of a different one. Merging would mint a hybrid
      // neither record described and hand the CLI's credential to a backend it
      // was never entered for, so one donor mode is required.
      halves: { id: 'halves', name: 'Halves CLI', type: 'cli', command: 'halves', enabled: true, models: ['a'], apiKey: 'sk-private' },
      'halves-tui': { id: 'halves-tui', name: 'Halves TUI', type: 'tui', command: 'halves', enabled: true, models: ['a'], endpoint: 'https://elsewhere.example.com' },
    } }));
    expect(await providerService.getProviderById('example-tui')).toMatchObject({ endpoint: 'https://api.example.com', apiKey: 'k' });
    expect(await providerService.getProviderById('other-tui')).not.toHaveProperty('apiKey');
    expect(await providerService.getProviderById('halves-tui')).not.toHaveProperty('apiKey');
    expect(await providerService.getProviderById('halves')).not.toHaveProperty('endpoint');
  });

  it.skipIf(process.platform === 'win32')('refreshes Pi models and distinguishes authentication from probe failure', async () => {
    const command = join(TEST_DATA_DIR, 'pi');
    const emit = async (text, code = 0) => {
      await writeFile(command, `#!/usr/bin/env node\nif (process.argv[2] !== '--list-models') process.exit(9);\nconsole.log(${JSON.stringify(text)}); process.exit(${code});\n`);
      await chmod(command, 0o755);
    };
    await emit('provider model context max-out thinking images\nexample model-a 200K 32K yes yes');
    const provider = await providerService.createProvider({ name: 'Pi test', type: 'cli', command, models: [] });
    const refreshed = await providerService.refreshProviderModels(provider.id);
    expect(refreshed.models).toEqual(['example/model-a']);
    await emit('Temporary transport failure', 1);
    await expect(providerService.refreshProviderModels(provider.id)).rejects.toThrow('failed');
    expect((await providerService.getProviderById(provider.id)).models).toEqual(['example/model-a']);
    await emit('No models available. Use /login to authenticate.');
    await expect(providerService.refreshProviderModels(provider.id)).rejects.toThrow('no authenticated models');
    expect((await providerService.getProviderById(provider.id)).models).toEqual(['example/model-a']);
    expect(await providerService._fetchPiModels({ command })).toEqual([]);
    await emit('No models available. Use /login to authenticate.', 1);
    expect(await providerService._fetchPiModels({ command })).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('probes the catalog through the credential bootstrap, not the bare harness', async () => {
    // The harness itself is never on PATH here: it exists only behind the
    // bootstrap CLI, which is the point — a probe that spawned the bare
    // harness would fail outright rather than answer for the credential the
    // bootstrap mints. The stub refuses any argv but the wrapped shape.
    const bootstrap = join(TEST_DATA_DIR, 'token-cli');
    await writeFile(bootstrap, [
      '#!/usr/bin/env node',
      "const argv = process.argv.slice(2).join(' ');",
      "if (argv !== 'run pi-harness -- --list-models') { console.error('unexpected argv: ' + argv); process.exit(9); }",
      "console.log('provider model context max-out thinking images');",
      "console.log('example model-a 200K 32K yes yes');",
    ].join('\n'));
    await chmod(bootstrap, 0o755);

    const provider = await providerService.createProvider({
      name: 'Bootstrapped Pi', type: 'cli', command: join(TEST_DATA_DIR, 'pi'), models: [],
      credentialBootstrap: { command: bootstrap, args: ['run'], harnessId: 'pi-harness', argsSeparator: '--' },
    });
    expect((await providerService.refreshProviderModels(provider.id)).models).toEqual(['example/model-a']);
  });

  it('should create a provider', async () => {
    const provider = await providerService.createProvider({
      name: 'Test Provider',
      type: 'cli',
      command: 'test',
      args: ['--version']
    });

    expect(provider).toBeDefined();
    expect(provider.id).toBe('test-provider');
    expect(provider.name).toBe('Test Provider');
    expect(provider.type).toBe('cli');
  });

  it('persists Ollama generation controls when creating a provider', async () => {
    const provider = await providerService.createProvider({
      name: 'Local Ollama', type: 'cli', command: 'opencode', ollamaBacked: true,
      temperature: 0.6, thinking: false,
    });
    expect(provider).toMatchObject({ temperature: 0.6, thinking: false });
  });

  it('preserves the lmstudioBacked marker through creation', async () => {
    // `createProvider` has an EXPLICIT field list (unlike `updateProvider`'s
    // spread), so a backend marker it does not name is silently dropped — the
    // record then resolves no namespace, OpenCode falls through to its own
    // built-in provider, and model refresh probes the harness instead of the
    // LM Studio server.
    const provider = await providerService.createProvider({
      name: 'Local LM Studio', type: 'cli', command: 'opencode', lmstudioBacked: true,
    });
    expect(provider.lmstudioBacked).toBe(true);
  });

  it('should get all providers', async () => {
    await providerService.createProvider({
      name: 'Test Provider 1',
      type: 'cli',
      command: 'test1'
    });

    await providerService.createProvider({
      name: 'Test Provider 2',
      type: 'api',
      endpoint: 'https://api.example.com'
    });

    const { providers } = await providerService.getAllProviders();
    expect(providers).toHaveLength(2);
  });

  it('should set active provider', async () => {
    const newProvider = await providerService.createProvider({
      name: 'Test Provider',
      type: 'cli',
      command: 'test'
    });

    const active = await providerService.setActiveProvider(newProvider.id);
    expect(active).toBeDefined();
    expect(active.id).toBe(newProvider.id);

    const activeProvider = await providerService.getActiveProvider();
    expect(activeProvider.id).toBe(newProvider.id);
  });

  it('should update a provider', async () => {
    const newProvider = await providerService.createProvider({
      name: 'Test Provider',
      type: 'cli',
      command: 'test'
    });

    const updated = await providerService.updateProvider(newProvider.id, {
      command: 'updated-test'
    });

    expect(updated.command).toBe('updated-test');
  });

  it('should delete a provider', async () => {
    const newProvider = await providerService.createProvider({
      name: 'Test Provider',
      type: 'cli',
      command: 'test'
    });

    const deleted = await providerService.deleteProvider(newProvider.id);
    expect(deleted).toBe(true);

    const retrieved = await providerService.getProviderById(newProvider.id);
    expect(retrieved).toBeNull();
  });

  it('should throw error for duplicate provider', async () => {
    await providerService.createProvider({
      name: 'Test Provider',
      type: 'cli',
      command: 'test'
    });

    await expect(
      providerService.createProvider({
        name: 'Test Provider',
        type: 'cli',
        command: 'test'
      })
    ).rejects.toThrow('Provider with this ID already exists');
  });

  // Guards the regression noted in AGENTS.md: `updateProvider` uses spread so
  // existing providers preserve custom fields, but `createProvider` has an
  // explicit field list. A field added to the schema without being added to
  // `createProvider` would silently disappear on the create → save → load
  // round-trip. Exhaust every field in the explicit list.
  it('round-trips every field defined by createProvider through save + reload', async () => {
    const seed = {
      id: 'parity-fixture',
      name: 'Parity Fixture',
      type: 'tui',
      command: 'claude',
      args: ['exec', '--full-auto'],
      endpoint: 'https://api.example.com/v1',
      apiKey: 'sk-test-secret',
      models: ['model-a', 'model-b', 'model-c'],
      hardwareRequirements: { platforms: ['darwin'], minMemoryGb: 32 },
      modelHardwareRequirements: { 'model-c': { minMemoryGb: 64 } },
      defaultModel: 'model-a',
      effort: 'xhigh',
      lightModel: 'model-b',
      mediumModel: 'model-a',
      heavyModel: 'model-c',
      ultraModel: 'model-c',
      fallbackProvider: 'fallback-provider-id',
      fallbackModel: 'fallback-model-id',
      numCtx: 32768,
      contextWindow: 1000000,
      timeout: 600000,
      enabled: false,
      mtplxBacked: true,
      envVars: { OPENAI_BASE_URL: 'https://example.com', LOG_LEVEL: 'debug' },
      secretEnvVars: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
      headlessArgs: ['--quiet', '--no-color'],
      tuiPromptDelayMs: 5000,
      lowPriorityOnUsageLimit: true,
    };

    const created = await providerService.createProvider(seed);

    // First-pass: createProvider itself returns the full record
    for (const key of Object.keys(seed)) {
      expect(created[key]).toStrictEqual(seed[key]);
    }

    // Second-pass: after a fresh service instance reads from disk, every field
    // must survive the JSON write + parse round-trip
    const reloadedService = createProviderService({
      dataDir: TEST_DATA_DIR,
      providersFile: 'providers.json'
    });
    const reloaded = await reloadedService.getProviderById('parity-fixture');

    expect(reloaded).not.toBeNull();
    for (const key of Object.keys(seed)) {
      expect(reloaded[key]).toStrictEqual(seed[key]);
    }
  });

  describe('getSampleProviders', () => {
    it('should return sample providers from default sample file', async () => {
      // No providers created yet — all samples should be returned
      const samples = await providerService.getSampleProviders();
      expect(Array.isArray(samples)).toBe(true);
      expect(samples.length).toBeGreaterThan(0);
      // Should include claude-code-bedrock from the default sample
      const bedrock = samples.find(p => p.id === 'claude-code-bedrock');
      expect(bedrock).toBeDefined();
      expect(bedrock.name).toBe('Claude Code CLI: Bedrock');
      expect(samples.find(p => p.id === 'codex-tui')?.contextWindow).toBe(1000000);
      expect(samples.find(p => p.id === 'antigravity-cli')?.contextWindow).toBe(1048576);
      // Kimi Code process providers ship disabled with the K2 256K window.
      expect(samples.find(p => p.id === 'kimi-cli')?.contextWindow).toBe(256000);
      expect(samples.find(p => p.id === 'kimi-tui')?.command).toBe('kimi');
    });

    it('should exclude providers already in user config', async () => {
      // Create a provider with an ID that matches a sample
      await providerService.createProvider({
        id: 'claude-code',
        name: 'Claude Code CLI',
        type: 'cli',
        command: 'claude'
      });

      const samples = await providerService.getSampleProviders();
      const claudeCode = samples.find(p => p.id === 'claude-code');
      expect(claudeCode).toBeUndefined();
    });

    it('should overlay host app sample over toolkit defaults', async () => {
      // Pre-create providers.json with one existing provider so loadProviders
      // doesn't bootstrap from sampleFile
      const providersPath = join(TEST_DATA_DIR, 'providers-overlay.json');
      await writeFile(providersPath, JSON.stringify({
        activeProvider: 'existing',
        providers: {
          existing: { id: 'existing', name: 'Existing', type: 'cli', command: 'test' }
        }
      }));

      // Create a host app sample with a unique provider
      const samplePath = join(TEST_DATA_DIR, 'custom-sample.json');
      await writeFile(samplePath, JSON.stringify({
        activeProvider: 'custom-cli',
        providers: {
          'custom-cli': {
            id: 'custom-cli',
            name: 'Custom CLI',
            type: 'cli',
            command: 'custom',
            args: [],
            models: [],
            timeout: 300000,
            enabled: true
          }
        }
      }));

      const serviceWithSample = createProviderService({
        dataDir: TEST_DATA_DIR,
        providersFile: 'providers-overlay.json',
        sampleFile: samplePath
      });

      const samples = await serviceWithSample.getSampleProviders();
      const custom = samples.find(p => p.id === 'custom-cli');
      expect(custom).toBeDefined();
      expect(custom.name).toBe('Custom CLI');
      // 'existing' should NOT appear (already in user's config)
      const existing = samples.find(p => p.id === 'existing');
      expect(existing).toBeUndefined();
    });
  });

  describe('Codex provider auto-migration', () => {
    const CODEX_SENTINEL = 'codex-configured-default';

    const writeProvidersFile = async (data) => {
      await writeFile(
        join(TEST_DATA_DIR, 'providers.json'),
        JSON.stringify(data, null, 2)
      );
    };

    const readProvidersFile = async () => {
      const { readFile } = await import('fs/promises');
      const raw = await readFile(join(TEST_DATA_DIR, 'providers.json'), 'utf-8');
      return JSON.parse(raw);
    };

    it('preserves a real Codex model selection on first read', async () => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            args: ['exec', '--full-auto'],
            models: ['gpt-5.2', 'gpt-5-codex'],
            defaultModel: 'gpt-5.2',
            lightModel: 'gpt-5',
            mediumModel: 'gpt-5.2',
            heavyModel: 'gpt-5.2'
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual(['gpt-5.2', 'gpt-5-codex']);
      expect(codex.defaultModel).toBe('gpt-5.2');
      expect(codex.lightModel).toBe('gpt-5');
      expect(codex.mediumModel).toBe('gpt-5.2');
      expect(codex.heavyModel).toBe('gpt-5.2');
      expect(codex.ultraModel).toBeUndefined();

      const onDisk = await readProvidersFile();
      expect(onDisk.providers.codex.defaultModel).toBe('gpt-5.2');
      expect(onDisk.providers.codex.models).toEqual(['gpt-5.2', 'gpt-5-codex']);
    });

    it('migrates a sentinel-only Codex CLI config to selectable tiers', async () => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            args: ['exec'],
            models: [CODEX_SENTINEL],
            defaultModel: CODEX_SENTINEL,
            lightModel: CODEX_SENTINEL,
            mediumModel: CODEX_SENTINEL,
            heavyModel: CODEX_SENTINEL,
            contextWindow: 1000000
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-mini',
      ]);
      expect(codex.defaultModel).toBe('gpt-5.6-terra');
      expect(codex.lightModel).toBe('gpt-5.6-luna');
      expect(codex.mediumModel).toBe('gpt-5.6-terra');
      expect(codex.heavyModel).toBe('gpt-5.6-sol');
      expect(codex.ultraModel).toBe('gpt-6-astra');
    });

    it('migrates a sentinel-only Codex TUI config to selectable tiers', async () => {
      await writeProvidersFile({
        activeProvider: 'codex-tui',
        providers: {
          'codex-tui': {
            id: 'codex-tui',
            name: 'Codex TUI',
            type: 'tui',
            command: 'codex',
            models: [CODEX_SENTINEL],
            defaultModel: CODEX_SENTINEL,
            lightModel: CODEX_SENTINEL,
            mediumModel: CODEX_SENTINEL,
            heavyModel: CODEX_SENTINEL,
            ultraModel: 'gpt-6.2-astra',
          },
        },
      });

      const codexTui = await providerService.getProviderById('codex-tui');
      expect(codexTui.models).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-mini',
      ]);
      expect(codexTui.defaultModel).toBe('gpt-5.6-terra');
      expect(codexTui.lightModel).toBe('gpt-5.6-luna');
      expect(codexTui.mediumModel).toBe('gpt-5.6-terra');
      expect(codexTui.heavyModel).toBe('gpt-5.6-sol');
      expect(codexTui.ultraModel).toBe('gpt-6.2-astra');
    });

    it.each([undefined, null, ''])('fills and persists an unset ultra tier (%j) for an already-current Codex catalog', async (ultraModel) => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            type: 'cli',
            command: 'codex',
            contextWindow: 1000000,
            models: CODEX_SHIPPED_MODELS,
            ultraModel,
          },
        },
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.ultraModel).toBe('gpt-6-astra');
      const onDisk = await readProvidersFile();
      expect(onDisk.providers.codex).toMatchObject({ models: CODEX_SHIPPED_MODELS, ultraModel: 'gpt-6-astra' });
    });

    it.each([
      ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
      ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'],
    ].map(models => [models]))('widens a prior-seeded Codex catalog without changing selected pins (%j)', async (priorModels) => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            models: [...priorModels],
            defaultModel: 'gpt-5.6-luna',
            lightModel: 'gpt-5.6-sol',
            mediumModel: 'gpt-5.6-luna',
            heavyModel: 'gpt-5.6-terra',
          },
        },
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-mini',
      ]);
      expect(codex.defaultModel).toBe('gpt-5.6-luna');
      expect(codex.lightModel).toBe('gpt-5.6-sol');
      expect(codex.mediumModel).toBe('gpt-5.6-luna');
      expect(codex.heavyModel).toBe('gpt-5.6-terra');
      expect(codex.ultraModel).toBe('gpt-6-astra');
    });

    it('widens the 2026-08 seeded Codex catalog to include GPT-6 and GPT-5.4/5.5 models', async () => {
      const priorModels = ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.3-codex-spark'];
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            models: [...priorModels],
            defaultModel: 'gpt-5.6-terra',
            lightModel: 'gpt-5.6-luna',
            mediumModel: 'gpt-5.6-terra',
            heavyModel: 'gpt-5.6-sol',
          },
        },
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-mini',
      ]);
    });

    it('does not touch non-codex providers', async () => {
      await writeProvidersFile({
        activeProvider: 'claude-code',
        providers: {
          'claude-code': {
            id: 'claude-code',
            name: 'Claude Code',
            type: 'cli',
            command: 'claude',
            models: ['claude-opus-4-7', 'claude-sonnet-4-6'],
            defaultModel: 'claude-opus-4-7'
          },
          'openai-api': {
            id: 'openai-api',
            name: 'OpenAI',
            type: 'api',
            apiKey: 'sk-test',
            models: ['gpt-5.2', 'gpt-5'],
            defaultModel: 'gpt-5.2'
          }
        }
      });

      const claude = await providerService.getProviderById('claude-code');
      const openai = await providerService.getProviderById('openai-api');
      expect(claude.defaultModel).toBe('claude-opus-4-7');
      expect(claude.models).toEqual(['claude-opus-4-7', 'claude-sonnet-4-6']);
      expect(openai.defaultModel).toBe('gpt-5.2');
      expect(openai.models).toEqual(['gpt-5.2', 'gpt-5']);
    });

    it('does not touch a codex entry that is type:"api" (only type:"cli" matches)', async () => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex API',
            type: 'api',
            apiKey: 'sk-test',
            models: ['gpt-5.2'],
            defaultModel: 'gpt-5.2'
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.defaultModel).toBe('gpt-5.2');
      expect(codex.models).toEqual(['gpt-5.2']);
    });

    it('preserves other codex fields (command, args, enabled, envVars)', async () => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            args: ['exec', '--full-auto', '--dangerously-bypass-approvals-and-sandbox'],
            enabled: true,
            envVars: { OPENAI_BASE_URL: 'https://example.com' },
            models: ['gpt-5.2'],
            defaultModel: 'gpt-5.2'
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.command).toBe('codex');
      expect(codex.args).toEqual([
        'exec',
        '--full-auto',
        '--dangerously-bypass-approvals-and-sandbox'
      ]);
      expect(codex.enabled).toBe(true);
      expect(codex.envVars).toEqual({ OPENAI_BASE_URL: 'https://example.com' });
    });

    it('preserves a partial legacy config rather than erasing its selected model', async () => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            type: 'cli',
            command: 'codex',
            models: [CODEX_SENTINEL],
            defaultModel: 'gpt-5.2'
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual([CODEX_SENTINEL]);
      expect(codex.defaultModel).toBe('gpt-5.2');
    });

    it('upgrades default Codex and Antigravity context windows on first read', async () => {
      await writeProvidersFile({
        activeProvider: 'codex-tui',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            contextWindow: 128000,
            models: [CODEX_SENTINEL],
            defaultModel: CODEX_SENTINEL
          },
          'codex-tui': {
            id: 'codex-tui',
            name: 'Codex TUI',
            type: 'tui',
            command: 'codex',
            models: [CODEX_SENTINEL],
            defaultModel: CODEX_SENTINEL
          },
          'antigravity-cli': {
            id: 'antigravity-cli',
            name: 'Antigravity CLI',
            type: 'cli',
            command: 'agy',
            contextWindow: 128000,
            models: ['antigravity-configured-default'],
            defaultModel: 'antigravity-configured-default'
          },
          custom: {
            id: 'custom',
            name: 'Custom CLI',
            type: 'cli',
            command: 'custom',
            contextWindow: 128000
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      const codexTui = await providerService.getProviderById('codex-tui');
      const antigravity = await providerService.getProviderById('antigravity-cli');
      const custom = await providerService.getProviderById('custom');

      expect(codex.contextWindow).toBe(1000000);
      expect(codexTui.contextWindow).toBe(1000000);
      expect(antigravity.contextWindow).toBe(1048576);
      expect(custom.contextWindow).toBe(128000);
    });

    it.each([
      ['/opt/example/bin/codex', 'cli', 1000000],
      ['C:\\Tools\\Codex.EXE', 'tui', 1000000],
      ['/opt/example/bin/agy', 'cli', 1048576],
      ['AGY.EXE', 'tui', 1048576],
    ])('upgrades the stale context window for custom %s providers', async (command, type, contextWindow) => {
      await writeProvidersFile({
        activeProvider: 'custom',
        providers: { custom: { id: 'custom', type, command, contextWindow: 128000 } },
      });

      expect(await providerService.getProviderById('custom')).toMatchObject({ contextWindow });
      expect((await readProvidersFile()).providers.custom.contextWindow).toBe(contextWindow);
    });

    it('preserves user-tuned context windows above the stale generic value', async () => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            contextWindow: 512000,
            models: [CODEX_SENTINEL],
            defaultModel: CODEX_SENTINEL
          }
        }
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.contextWindow).toBe(512000);
    });

    it('migrates legacy Gemini providers to Antigravity agy providers', async () => {
      await writeProvidersFile({
        activeProvider: 'gemini-cli',
        providers: {
          'gemini-cli': {
            id: 'gemini-cli',
            name: 'Gemini CLI',
            type: 'cli',
            command: 'gemini',
            // Both model spellings: `-m` is the legacy short form agy rejects
            // outright, `--model` is a form agy DOES accept — but pinned to a
            // Gemini id agy can't resolve, so the migration must drop it too.
            args: ['--yolo', '-m', 'gemini-2.5-pro', '--model', 'gemini-1.5-flash', '--output-format', 'text'],
            envVars: { GEMINI_SANDBOX: 'false', KEEP_ME: '1' },
            models: ['gemini-2.5-pro'],
            defaultModel: 'gemini-2.5-pro'
          },
          'gemini-tui': {
            id: 'gemini-tui',
            name: 'Gemini TUI',
            type: 'tui',
            command: 'gemini',
            args: ['--yolo'],
            envVars: { GEMINI_SANDBOX: 'false' },
          }
        }
      });

      const antigravity = await providerService.getProviderById('antigravity-cli');
      const antigravityTui = await providerService.getProviderById('antigravity-tui');
      const legacy = await providerService.getProviderById('gemini-cli');
      const active = await providerService.getActiveProvider();

      expect(active.id).toBe('antigravity-cli');
      expect(legacy).toBeNull();
      expect(antigravity.command).toBe('agy');
      // No `--model` survives: a Gemini id would break every agy run AND
      // permanently suppress PortOS's own model injection via hasModelFlag.
      expect(antigravity.args).toEqual(['--dangerously-skip-permissions', '--print']);
      expect(antigravity.args).not.toContain('--model');
      expect(antigravityTui.args).not.toContain('--model');
      expect(antigravity.defaultModel).toBe('antigravity-configured-default');
      expect(antigravity.contextWindow).toBe(1048576);
      expect(antigravity.envVars).toEqual({ KEEP_ME: '1' });
      expect(antigravityTui.command).toBe('agy');
      expect(antigravityTui.args).toEqual(['--dangerously-skip-permissions']);
      expect(antigravityTui.contextWindow).toBe(1048576);
      // agy takes a per-session --model, so the migrated provider ships the
      // selectable catalog alongside the sentinel.
      expect(antigravity.models[0]).toBe('antigravity-configured-default');
      expect(antigravity.models).toContain('claude-opus-5-5-high');
    });

    it('widens a sentinel-only Antigravity model list to the selectable catalog', async () => {
      await writeProvidersFile({
        activeProvider: 'antigravity-cli',
        providers: {
          'antigravity-cli': {
            id: 'antigravity-cli',
            name: 'Antigravity CLI',
            type: 'cli',
            command: 'agy',
            contextWindow: 1048576,
            models: ['antigravity-configured-default'],
            defaultModel: 'antigravity-configured-default',
            lightModel: 'antigravity-configured-default'
          }
        }
      });

      const antigravity = await providerService.getProviderById('antigravity-cli');
      expect(antigravity.models.length).toBeGreaterThan(1);
      expect(antigravity.models[0]).toBe('antigravity-configured-default');
      expect(antigravity.models).toContain('gemini-4-neon-medium');
      expect(antigravity.models).toContain('gemini-4-hydrogen-xhigh');
      expect(antigravity.models).toContain('gemini-pro-orchestrator-neon');
      expect(antigravity.models).toContain('gemini-4-argon-medium');
      expect(antigravity.models).toContain('gemini-3.8-flash-high');
      expect(antigravity.models).toContain('claude-sonnet-5-5-high');
      expect(antigravity.defaultModel).toBe('gemini-4-neon-medium');
      expect(antigravity.lightModel).toBe('gemini-3.8-flash-medium');
      expect(antigravity.mediumModel).toBe('gemini-4-neon-medium');
      expect(antigravity.heavyModel).toBe('gemini-4-neon-high');
      expect(antigravity.ultraModel).toBe('gemini-4-neon-xhigh');
    });

    it('upgrades the Gemini 3.6 seeded Antigravity list to the current model catalog', async () => {
      const priorModels = [
        'antigravity-configured-default',
        'gemini-3.6-flash-high',
        'gemini-3.6-flash-medium',
        'gemini-3.6-flash-low',
        'gemini-3.5-flash-high',
        'gemini-3.5-flash-medium',
        'gemini-3.5-flash-low',
        'gemini-3.1-pro-high',
        'gemini-3.1-pro-low',
        'claude-sonnet-4-6',
        'claude-opus-4-6-thinking',
        'gpt-oss-120b-medium',
      ];
      await writeProvidersFile({
        activeProvider: 'antigravity-cli',
        providers: {
          'antigravity-cli': {
            id: 'antigravity-cli',
            name: 'Antigravity CLI',
            type: 'cli',
            command: 'agy',
            contextWindow: 1048576,
            models: [...priorModels],
            defaultModel: 'antigravity-configured-default',
            lightModel: 'antigravity-configured-default'
          }
        }
      });

      const antigravity = await providerService.getProviderById('antigravity-cli');
      expect(antigravity.models).toContain('gemini-4-neon-medium');
      expect(antigravity.models).toContain('gemini-3.8-flash-high');
      expect(antigravity.models).toContain('gemini-3.8-flash-medium');
      expect(antigravity.models).toContain('gemini-3.8-flash-low');
      expect(antigravity.models).not.toContain('gemini-3.6-flash-high');
      expect(antigravity.defaultModel).toBe('gemini-4-neon-medium');
      expect(antigravity.lightModel).toBe('gemini-3.8-flash-medium');
      expect(antigravity.ultraModel).toBe('gemini-4-neon-xhigh');
    });

    it('upgrades the Gemini 3.7 seeded Antigravity list to the current model catalog', async () => {
      const priorModels = [
        'antigravity-configured-default',
        'gemini-3.7-flash-high',
        'gemini-3.7-flash-medium',
        'gemini-3.7-flash-low',
        'gemini-3.6-flash-high',
        'gemini-3.6-flash-medium',
        'gemini-3.6-flash-low',
        'gemini-3.5-flash-high',
        'gemini-3.5-flash-medium',
        'gemini-3.5-flash-low',
        'gemini-3.1-pro-high',
        'gemini-3.1-pro-low',
        'claude-sonnet-4-6',
        'claude-opus-4-6-thinking',
        'gpt-oss-120b-medium',
      ];
      await writeProvidersFile({
        activeProvider: 'antigravity-cli',
        providers: {
          'antigravity-cli': {
            id: 'antigravity-cli',
            name: 'Antigravity CLI',
            type: 'cli',
            command: 'agy',
            contextWindow: 1048576,
            models: [...priorModels],
            defaultModel: 'antigravity-configured-default',
            lightModel: 'antigravity-configured-default'
          }
        }
      });

      const antigravity = await providerService.getProviderById('antigravity-cli');
      expect(antigravity.models).toContain('gemini-4-neon-medium');
      expect(antigravity.models).toContain('gemini-3.8-flash-high');
      expect(antigravity.models).toContain('gemini-3.8-flash-medium');
      expect(antigravity.models).toContain('gemini-3.8-flash-low');
      expect(antigravity.models).not.toContain('gemini-3.7-flash-high');
      expect(antigravity.defaultModel).toBe('gemini-4-neon-medium');
      expect(antigravity.lightModel).toBe('gemini-3.8-flash-medium');
      expect(antigravity.ultraModel).toBe('gemini-4-neon-xhigh');
    });

    it.each(['cli', 'tui'])('refreshes the previous shipped Antigravity %s catalog while preserving pins', async (type) => {
      const id = `antigravity-${type}`;
      await writeProvidersFile({
        activeProvider: id,
        providers: {
          [id]: {
            id, name: 'Antigravity', type, command: 'agy', contextWindow: 1048576,
            models: ['antigravity-configured-default', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'gemini-3.7-flash-high', 'gemini-3.7-flash-medium', 'gemini-3.7-flash-low', 'gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low', 'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium'],
            defaultModel: 'claude-opus-4-6-thinking',
            lightModel: 'gemini-3.8-flash-low',
          },
        },
      });
      const provider = await providerService.getProviderById(id);
      expect(provider.models).toEqual(['antigravity-configured-default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium']);
      expect(provider.defaultModel).toBe('claude-opus-4-6-thinking');
      expect(provider.lightModel).toBe('gemini-3.8-flash-low');
      // Reading again keeps the migrated list stable.
      expect((await providerService.getProviderById(id)).models).toEqual(provider.models);
    });

    it.each(['cli', 'tui'])('upgrades the Gemini 3.8 / Claude 5.5 seeded Antigravity %s catalog to include Gemini 4 Neon and Carbon', async (type) => {
      const id = `antigravity-${type}`;
      await writeProvidersFile({
        activeProvider: id,
        providers: {
          [id]: {
            id, name: 'Antigravity', type, command: 'agy', contextWindow: 1048576,
            models: ['antigravity-configured-default', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium'],
            defaultModel: 'claude-opus-5-5-medium',
            lightModel: 'gemini-3.8-flash-low',
          },
        },
      });
      const provider = await providerService.getProviderById(id);
      expect(provider.models).toEqual(['antigravity-configured-default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium']);
      expect(provider.defaultModel).toBe('claude-opus-5-5-medium');
      expect(provider.lightModel).toBe('gemini-3.8-flash-low');
      expect((await providerService.getProviderById(id)).models).toEqual(provider.models);
    });

    it.each(['cli', 'tui'])('upgrades the Gemini 4 Argon seeded Antigravity %s catalog and sentinel pins without overwriting customized pins', async (type) => {
      const id = `antigravity-${type}`;
      await writeProvidersFile({
        activeProvider: id,
        providers: {
          [id]: {
            id, name: 'Antigravity', type, command: 'agy', contextWindow: 1048576,
            models: ['antigravity-configured-default', 'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium'],
            defaultModel: 'gemini-4-argon-high',
            lightModel: 'antigravity-configured-default',
            mediumModel: 'antigravity-configured-default',
            heavyModel: 'antigravity-configured-default',
          },
        },
      });
      const provider = await providerService.getProviderById(id);
      expect(provider.models).toContain('gemini-4-neon-medium');
      expect(provider.models).toContain('gemini-4-carbon-medium');
      expect(provider.models).toContain('gemini-4-hydrogen-xhigh');
      expect(provider.models).toContain('gemini-pro-orchestrator-neon');
      expect(provider.models).toContain('gemini-pro-orchestrator');
      expect(provider.models).toContain('gemini-pro-orchestrator-argon');
      expect(provider.models).not.toContain('gemini-pro-orchestrator-g1-pro');
      expect(provider.defaultModel).toBe('gemini-4-argon-high');
      expect(provider.lightModel).toBe('gemini-3.8-flash-medium');
      expect(provider.mediumModel).toBe('gemini-4-neon-medium');
      expect(provider.heavyModel).toBe('gemini-4-neon-high');
      expect(provider.ultraModel).toBe('gemini-4-neon-xhigh');
    });

    it.each(['cli', 'tui'])('upgrades the Gemini 4 Neon seeded Antigravity %s catalog to include Carbon and updated Orchestrator models while preserving pins', async (type) => {
      const id = `antigravity-${type}`;
      await writeProvidersFile({
        activeProvider: id,
        providers: {
          [id]: {
            id, name: 'Antigravity', type, command: 'agy', contextWindow: 1048576,
            models: [
              'antigravity-configured-default',
              'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
              'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low',
              'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
              'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-g1-pro',
              'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
              'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
              'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
              'gpt-oss-120b-medium',
            ],
            defaultModel: 'gemini-4-neon-high',
            lightModel: 'gemini-3.8-flash-low',
            mediumModel: 'gemini-4-neon-medium',
            heavyModel: 'gemini-4-argon-high',
            ultraModel: 'gemini-4-neon-xhigh',
          },
        },
      });
      const provider = await providerService.getProviderById(id);
      expect(provider.models).toEqual(expect.arrayContaining([
        'antigravity-configured-default',
        'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
        'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon',
      ]));
      expect(provider.models).not.toContain('gemini-pro-orchestrator-g1-pro');
      expect(provider.defaultModel).toBe('gemini-4-neon-high');
      expect(provider.lightModel).toBe('gemini-3.8-flash-low');
      expect(provider.mediumModel).toBe('gemini-4-neon-medium');
      expect(provider.heavyModel).toBe('gemini-4-argon-high');
      expect(provider.ultraModel).toBe('gemini-4-neon-xhigh');
    });

    // A failed `agy models` probe must be distinguishable from a real fetch.
    // Returning the shipped catalog here would persist it and toast "Models
    // refreshed", so a user whose service PATH can't resolve `agy` would pick a
    // model their plan may not have and only discover it when the run dies.
    it('reports a failed `agy models` probe as a refresh failure, leaving the stored list intact', async () => {
      const stored = ['antigravity-configured-default', 'gemini-3.1-pro-high'];
      await writeProvidersFile({
        activeProvider: 'antigravity-cli',
        providers: {
          'antigravity-cli': {
            id: 'antigravity-cli',
            name: 'Antigravity CLI',
            type: 'cli',
            command: '/nonexistent/path/to/agy',
            contextWindow: 1048576,
            models: [...stored],
            defaultModel: 'antigravity-configured-default'
          }
        }
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      // Throws with the REAL reason (and a 502) rather than collapsing to null,
      // which the route would have reported as "Provider not found or not an
      // API type" — misleading, since the provider exists and its type is fine.
      await expect(providerService.refreshProviderModels('antigravity-cli'))
        .rejects.toThrow(/'\/nonexistent\/path\/to\/agy models' failed/);
      errSpy.mockRestore();

      // And the previously-stored list is untouched on disk.
      const after = await providerService.getProviderById('antigravity-cli');
      expect(after.models).toEqual(stored);
    });

    it('leaves a user-customized Antigravity model list alone', async () => {
      await writeProvidersFile({
        activeProvider: 'antigravity-cli',
        providers: {
          'antigravity-cli': {
            id: 'antigravity-cli',
            name: 'Antigravity CLI',
            type: 'cli',
            command: 'agy',
            contextWindow: 1048576,
            models: ['antigravity-configured-default', 'my-tuned-model'],
            defaultModel: 'my-tuned-model'
          }
        }
      });

      const antigravity = await providerService.getProviderById('antigravity-cli');
      expect(antigravity.models).toEqual(['antigravity-configured-default', 'my-tuned-model']);
    });
  });

  describe('testProvider — network layer (api type)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('returns success shape when the api endpoint responds ok', async () => {
      const models = { data: [{ id: 'gpt-5' }, { id: 'gpt-4' }] };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => models,
      }));

      const p = await providerService.createProvider({
        name: 'Test API',
        type: 'api',
        endpoint: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        // custom (non-allowlisted) host + secret ⇒ requires explicit opt-in
        allowCustomEndpoint: true,
      });

      const result = await providerService.testProvider(p.id);
      expect(result.success).toBe(true);
      expect(result.models).toEqual(['gpt-5', 'gpt-4']);
      expect(result.endpoint).toBe('https://api.example.com/v1');
    });

    it('returns failure shape when fetch rejects (e.g. timeout / network error)', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('The operation was aborted.', 'TimeoutError')));

      const p = await providerService.createProvider({
        name: 'Stalled API',
        type: 'api',
        endpoint: 'https://stalled.example.com/v1',
      });

      const result = await providerService.testProvider(p.id);
      expect(result.success).toBe(false);
      expect(typeof result.error).toBe('string');
      expect(result.error).toMatch(/API not reachable/);
    });

    it('blocks a keyed custom endpoint that has not opted in (SSRF / key exfil guard)', async () => {
      const spy = vi.fn();
      vi.stubGlobal('fetch', spy);

      const p = await providerService.createProvider({
        name: 'Hostile API',
        type: 'api',
        endpoint: 'https://evil.example.com/v1',
        apiKey: 'sk-secret',
      });

      const result = await providerService.testProvider(p.id);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Endpoint blocked/);
      // key must never leave the box — fetch is not even called
      expect(spy).not.toHaveBeenCalled();
    });

    it('returns failure shape when server responds with non-ok status', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
      }));

      const p = await providerService.createProvider({
        name: 'Unauthorized API',
        type: 'api',
        endpoint: 'https://auth.example.com/v1',
      });

      const result = await providerService.testProvider(p.id);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/API not reachable/);
    });
  });

  describe('Claude Ollama (ollama-backed) model refresh', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // Mock fetch for an Ollama daemon: /api/tags lists models, /api/show reports
    // per-model capabilities. `caps[name]` controls which models report `tools`.
    const stubOllama = (names, caps) => {
      vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
        if (String(url).endsWith('/api/tags')) {
          return { ok: true, json: async () => ({ models: names.map((n) => ({ name: n })) }) };
        }
        if (String(url).endsWith('/api/show')) {
          const body = JSON.parse(opts?.body || '{}');
          const capabilities = caps[body.model];
          return { ok: true, json: async () => (capabilities ? { capabilities } : {}) };
        }
        return { ok: false, status: 404 };
      }));
    };

    it('sends requests from the shipped Ollama API and Claude TUI providers to IPv4 loopback', async () => {
      const fetchModels = vi.fn(async (url) => {
        switch (url) {
          case 'http://127.0.0.1:11434/v1/models':
            return { ok: true, json: async () => ({ data: [{ id: 'example-model' }] }) };
          case 'http://127.0.0.1:11434/api/tags':
            return { ok: true, json: async () => ({ models: [{ name: 'example-model' }] }) };
          case 'http://127.0.0.1:11434/api/show':
            return { ok: true, json: async () => ({ capabilities: ['tools'] }) };
          default:
            return { ok: false, status: 404 };
        }
      });
      vi.stubGlobal('fetch', fetchModels);
      const seeded = createProviderService({
        dataDir: TEST_DATA_DIR,
        sampleFile: fileURLToPath(new URL('../../../data.reference/providers.json', import.meta.url)),
      });

      expect(await seeded.testProvider('ollama')).toMatchObject({
        success: true, models: ['example-model'],
      });
      expect(await seeded.fetchProviderModels('claude-ollama-tui')).toEqual(['example-model']);
    });

    it('pulls Ollama models filtered to tool-use-capable ones (by capabilities)', async () => {
      stubOllama(['qwen2.5:7b', 'gemma2:9b', 'llama3.1:8b'], {
        'qwen2.5:7b': ['completion', 'tools'],
        'gemma2:9b': ['completion', 'vision'],   // no tools → excluded
        'llama3.1:8b': ['completion', 'tools'],
      });

      const p = await providerService.createProvider({
        name: 'Claude Ollama (local model)',
        type: 'cli',
        command: 'claude',
        ollamaBacked: true,
        envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' },
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(['qwen2.5:7b', 'llama3.1:8b']);
    });

    it('falls back to the id heuristic when /api/show reports no capabilities', async () => {
      stubOllama(['qwen2.5:7b', 'gemma2:9b'], {}); // no capabilities reported for any

      const p = await providerService.createProvider({
        name: 'Claude Ollama',
        type: 'cli',
        command: 'claude',
        envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
      });

      const updated = await providerService.refreshProviderModels(p.id);
      // qwen matches the tool-use heuristic; gemma2 does not.
      expect(updated.models).toEqual(['qwen2.5:7b']);
    });

    it('refreshes models for an ollama-backed TUI provider too', async () => {
      stubOllama(['qwen2.5:7b', 'gemma2:9b'], {
        'qwen2.5:7b': ['completion', 'tools'],
        'gemma2:9b': ['completion', 'vision'],
      });

      const p = await providerService.createProvider({
        name: 'Claude Ollama TUI (local model)',
        type: 'tui',
        command: 'claude',
        ollamaBacked: true,
        envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' },
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(['qwen2.5:7b']);
    });

    it('reports a non-ollama-backed TUI provider as unsupported, not as missing', async () => {
      // An unknown TUI provider has no catalog to fetch. It must say THAT,
      // not fall out as null and get rendered as
      // "Provider not found", which is false: it exists and its type is fine.
      const p = await providerService.createProvider({
        name: 'Example TUI',
        type: 'tui',
        command: 'example-tui',
        models: ['example-model'],
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/not supported for tui provider/i);
      expect(err.status).toBe(400);
      // The configured list is untouched.
      const after = await providerService.getProviderById(p.id);
      expect(after.models).toEqual(['example-model']);
    });

    it('returns null only for a provider that does not exist', async () => {
      // The one remaining meaning of null — what lets the route's 404 say
      // plainly "Provider not found" rather than guessing at a reason.
      expect(await providerService.refreshProviderModels('no-such-provider')).toBeNull();
    });

    describe('fetchProviderModels — the compute half, without the write', () => {
      const ollamaCli = {
        name: 'Claude Ollama (local model)',
        type: 'cli',
        command: 'claude',
        ollamaBacked: true,
        models: ['stale-model'],
        envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' },
      };

      it('returns the probed list and leaves the stored one untouched', async () => {
        stubOllama(['qwen2.5:7b', 'gemma2:9b'], {
          'qwen2.5:7b': ['completion', 'tools'],
          'gemma2:9b': ['completion', 'vision'],
        });
        const p = await providerService.createProvider(ollamaCli);

        expect(await providerService.fetchProviderModels(p.id)).toEqual(['qwen2.5:7b']);
        // The whole point of the split: a caller can fan ONE probe out to
        // several providers itself, so this call must not have persisted.
        expect((await providerService.getProviderById(p.id)).models).toEqual(['stale-model']);
      });

      it('is what refreshProviderModels persists — the two halves cannot drift', async () => {
        stubOllama(['qwen2.5:7b', 'gemma2:9b'], {
          'qwen2.5:7b': ['completion', 'tools'],
          'gemma2:9b': ['completion', 'vision'],
        });
        const p = await providerService.createProvider(ollamaCli);

        const fetched = await providerService.fetchProviderModels(p.id);
        const persisted = await providerService.refreshProviderModels(p.id);
        expect(persisted.models).toEqual(fetched);
        expect((await providerService.getProviderById(p.id)).models).toEqual(fetched);
      });

      it('applying a fetched list to a SIBLING provider matches refreshing it directly', async () => {
        // The dedup path in localLlm.js: probe once through one member of a
        // group, then `updateProvider(id, { models })` every member.
        stubOllama(['qwen2.5:7b', 'gemma2:9b'], {
          'qwen2.5:7b': ['completion', 'tools'],
          'gemma2:9b': ['completion', 'vision'],
        });
        const lead = await providerService.createProvider({ ...ollamaCli, name: 'Lead Ollama' });
        const sibling = await providerService.createProvider({ ...ollamaCli, name: 'Sibling Ollama', type: 'tui' });

        const models = await providerService.fetchProviderModels(lead.id);
        const applied = await providerService.updateProvider(sibling.id, { models });
        const directly = await providerService.refreshProviderModels(sibling.id);

        expect(applied.models).toEqual(directly.models);
        // Every other field survives the apply — `updateProvider` spreads.
        expect(applied.ollamaBacked).toBe(true);
        expect(applied.id).toBe(sibling.id);
      });

      it('returns null only for a provider that does not exist', async () => {
        expect(await providerService.fetchProviderModels('no-such-provider')).toBeNull();
      });

      it('throws (does not return null) when the probe fails', async () => {
        const p = await providerService.createProvider(ollamaCli);
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 })));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const err = await providerService.fetchProviderModels(p.id).catch(e => e);
        errSpy.mockRestore();

        expect(err).toBeInstanceOf(Error);
        expect(err.status).toBe(502);
        expect((await providerService.getProviderById(p.id)).models).toEqual(['stale-model']);
      });
    });

    // Pins the `provider.id === ANTIGRAVITY_TUI_ID` half of that arm's OR — the
    // same gap that was open on CURSOR_TUI_ID. Every other antigravity-TUI test
    // matches on the `agy` command, so deleting the id clause left the suite
    // green while a shipped antigravity-tui repointed at a wrapper lost refresh.
    it('reaches the agy fetcher for a shipped antigravity-tui repointed at a wrapper', async () => {
      await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({
        activeProvider: 'antigravity-tui',
        providers: {
          'antigravity-tui': {
            id: 'antigravity-tui', name: 'Antigravity TUI', type: 'tui',
            command: '/nonexistent/path/to/agy-wrap', contextWindow: 1048576,
            models: ['antigravity-configured-default'],
            defaultModel: 'antigravity-configured-default',
          },
        },
      }, null, 2));

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels('antigravity-tui').catch(e => e);
      errSpy.mockRestore();

      // Reached the agy fetcher (which then failed on the bogus path). Without
      // the id clause it would fall to the `else` and report "not supported".
      expect(err.message).toMatch(/agy-wrap models' failed/);
      expect(err.message).not.toMatch(/not supported/i);
    });
  });

  describe('Cursor Agent model refresh (`cursor-agent models`)', () => {
    // Stand in for the real binary with a script that prints a captured excerpt
    // of `cursor-agent models` — header line, blank line, `<id> - <Label>` rows,
    // trailing `Tip:` paragraph. Shell-script based, so POSIX only; CI is
    // ubuntu-latest and the assertions below are about parsing, not spawning.
    const writeFakeCursor = async (body, setup = '') => {
      const path = join(TEST_DATA_DIR, 'cursor-agent');
      await writeFile(path, `#!/bin/sh\n${setup}\ncat <<'EOF'\n${body}\nEOF\n`);
      await chmod(path, 0o755);
      return path;
    };

    const SAMPLE = [
      'Available models',
      '',
      'auto - Auto (current, default)',
      'gpt-5.3-codex-low - Codex 5.3 Low',
      'gpt-5.3-codex-low-fast - Codex 5.3 Low Fast',
      'composer-2.5 - Composer 2.5',
      'claude-opus-5-thinking-high - Opus 5 1M Thinking',
      '',
      "Tip: use --model <id> (or /model <id> in interactive mode) to switch. Parameterized models also accept quoted overrides, e.g. --model 'claude-opus-4-8[context=1m,effort=high,fast=false]'.",
    ].join('\n');

    it.skipIf(process.platform === 'win32')('persists the live catalog for a cursor CLI provider', async () => {
      const command = await writeFakeCursor(SAMPLE, '[ -z "$PRIVACY_VAULT_KEY" ] && [ "$CURSOR_API_KEY" = "example-cursor" ] || exit 1');
      const p = await providerService.createProvider({
        name: 'Cursor Agent CLI',
        type: 'cli',
        command,
        models: ['auto', 'composer-2.5'],
        defaultModel: 'auto',
      });

      vi.stubEnv('PRIVACY_VAULT_KEY', 'example-vault');
      vi.stubEnv('CURSOR_API_KEY', 'example-cursor');
      const updated = await providerService.refreshProviderModels(p.id).finally(() => vi.unstubAllEnvs());
      expect(updated).not.toBeNull();
      // The full list as reported — `-fast` priority-compute twins included, and
      // `auto` retained (cursor's real router id, not a synthetic sentinel).
      expect(updated.models).toEqual([
        'auto',
        'gpt-5.3-codex-low',
        'gpt-5.3-codex-low-fast',
        'composer-2.5',
        'claude-opus-5-thinking-high',
      ]);
    });

    it.skipIf(process.platform === 'win32')('refreshes a cursor TUI provider too', async () => {
      // `cursor-agent --model` applies to the interactive session as well, so
      // the TUI arm must reach the fetcher rather than no-op to null.
      const command = await writeFakeCursor(SAMPLE);
      const p = await providerService.createProvider({
        name: 'Cursor Agent TUI',
        type: 'tui',
        command,
        models: ['auto'],
        defaultModel: 'auto',
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toContain('gpt-5.3-codex-low-fast');
    });

    // Pins the `provider.id === CURSOR_TUI_ID` half of the TUI arm's OR. Every
    // other test reaches that arm via the COMMAND (writeFakeCursor's script is
    // named `cursor-agent`), so deleting the id clause left the whole suite
    // green while this case — a shipped cursor-tui the user repointed at a
    // wrapper script — silently lost its refresh.
    it.skipIf(process.platform === 'win32')('refreshes a shipped cursor-tui repointed at a wrapper command', async () => {
      const cursorPath = await writeFakeCursor(SAMPLE);
      const wrapper = join(TEST_DATA_DIR, 'cursor-wrap');
      await writeFile(wrapper, `#!/bin/sh\nexec "${cursorPath}" "$@"\n`);
      await chmod(wrapper, 0o755);

      await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({
        activeProvider: 'cursor-tui',
        providers: {
          'cursor-tui': {
            id: 'cursor-tui', name: 'Cursor Agent TUI', type: 'tui',
            command: wrapper, models: ['auto'], defaultModel: 'auto',
          },
        },
      }, null, 2));

      const updated = await providerService.refreshProviderModels('cursor-tui');
      expect(updated, 'the id clause on the TUI arm no longer matches').not.toBeNull();
      expect(updated.models).toContain('gpt-5.3-codex-low');
    });

    // The mirror of the cursor ordering fix, for antigravity: its COMMAND test
    // used to sit fused to its name test BELOW the claude name test, so an `agy`
    // provider named "Antigravity Claude Sonnet 4.6" (a natural name — agy's own
    // catalog carries claude ids) got Anthropic's static list persisted onto it
    // and lost the configured-default sentinel while defaultModel still pointed
    // at it, blanking the model <select>.
    it('routes an agy provider on its command even when the NAME says claude', async () => {
      const stored = ['antigravity-configured-default', 'gemini-3.1-pro-high'];
      await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({
        activeProvider: 'antigravity-cli',
        providers: {
          'antigravity-cli': {
            id: 'antigravity-cli', name: 'Antigravity Claude Sonnet 4.6', type: 'cli',
            command: '/nonexistent/path/to/agy', contextWindow: 1048576,
            models: [...stored], defaultModel: 'antigravity-configured-default',
          },
        },
      }, null, 2));

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels('antigravity-cli').catch(e => e);
      errSpy.mockRestore();

      // Reached the AGY fetcher (which then failed on the bogus path) rather
      // than _fetchAnthropicModels, which would have persisted the cached
      // Claude catalog onto an agy provider.
      expect(err.message).toMatch(/agy models' failed/);
      const after = await providerService.getProviderById('antigravity-cli');
      expect(after.models).toEqual(stored);
      expect(after.models[0]).toBe('antigravity-configured-default');
    });

    // The name test still applies once no command has claimed the provider, and
    // a `claude` command still beats an "antigravity" name — the split must not
    // invert that. The catalog is a fixture: the old assertion read this
    // machine's `~/.claude` cache and required `claude-opus-5`, so a CI runner
    // with no Claude install failed the refresh instead of proving the route.
    const writeClaudeCatalog = async (models, fetchedAt = 1_700_000_000_000) => {
      const configDir = join(TEST_DATA_DIR, 'claude-config');
      const catalogDir = join(configDir, 'cache', 'model-catalog');
      await mkdir(catalogDir, { recursive: true });
      await writeFile(join(catalogDir, 'account.json'), JSON.stringify({
        version: 2,
        fetchedAt,
        catalog: { surface: 'cc', config: { id: 'cc', models }, state: {} },
      }));
      return configDir;
    };

    const writeFakeClaude = async (versionLine) => {
      const binDir = join(TEST_DATA_DIR, 'bin');
      await mkdir(binDir, { recursive: true });
      const command = join(binDir, 'claude');
      await writeFile(command, `#!/bin/sh\nprintf '%s\\n' '${versionLine}'\n`);
      await chmod(command, 0o755);
      return binDir;
    };

    const claudeEnv = (configDir, binDir) => ({
      CLAUDE_CONFIG_DIR: configDir,
      PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
    });

    it.skipIf(process.platform === 'win32').each(['cli', 'tui'])('refreshes a claude %s provider from the cached catalog', async (type) => {
      const configDir = await writeClaudeCatalog([
        { id: 'fixture-alpha', name: 'fixture-alpha', section: 'main' },
        { id: 'fixture-beta', name: 'fixture-beta', section: 'main' },
      ]);
      const binDir = await writeFakeClaude('2.1.280 (Claude Code)');
      const p = await providerService.createProvider({
        name: 'Claude via Antigravity',
        type,
        command: 'claude',
        models: ['x'],
        envVars: claudeEnv(configDir, binDir),
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(['fixture-alpha', 'fixture-beta']);
      expect(updated.models).not.toContain('antigravity-configured-default');
    });

    it('leaves the stored list when Claude Code has no cached catalog', async () => {
      const p = await providerService.createProvider({
        name: 'Claude via Antigravity',
        type: 'cli',
        command: 'claude',
        models: ['x'],
        envVars: { CLAUDE_CONFIG_DIR: join(TEST_DATA_DIR, 'empty-claude-config') },
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/has not cached a model catalog/);
      expect(err.status).toBe(502);
      expect((await providerService.getProviderById(p.id)).models).toEqual(['x']);
    });

    it.skipIf(process.platform === 'win32')('tells the user to upgrade when every cached model needs a newer CLI', async () => {
      const configDir = await writeClaudeCatalog([
        { id: 'needs-new', name: 'needs-new', section: 'main', min_claude_code_version: '9.0.0' },
      ]);
      const binDir = await writeFakeClaude('2.0.0 (Claude Code)');
      const p = await providerService.createProvider({
        name: 'Claude Code CLI',
        type: 'cli',
        command: 'claude',
        models: ['kept'],
        envVars: claudeEnv(configDir, binDir),
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err.message).toMatch(/upgrade `claude`/);
      expect(err.status).toBe(502);
      expect((await providerService.getProviderById(p.id)).models).toEqual(['kept']);
    });

    // …and the residual NAME half of that same split is pinned too. Left
    // unpinned, a future cleanup deletes it as apparently-redundant while the
    // client's mirrored `name.includes('antigravity')` keeps offering the
    // button — every click then 400s. That is precisely the client/server drift
    // the parity apparatus exists to prevent.
    it('still routes an antigravity-NAMED provider with an unrelated command to the agy fetcher', async () => {
      const p = await providerService.createProvider({
        name: 'Antigravity Nightly', type: 'cli', command: '/nonexistent/path/to/weird-wrapper', models: ['x'],
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err.message).toMatch(/weird-wrapper models' failed/);
      expect(err.message).not.toMatch(/not supported/i);
    });

    // A failed `cursor-agent models` probe must be distinguishable from a real
    // fetch. Returning the shipped 27-id seed here would persist it and toast
    // "Models refreshed", so a user whose service PATH can't resolve the binary
    // would pick a model their account may not have and only discover it when
    // the run dies.
    it('reports a failed probe as a refresh failure, leaving the stored list intact', async () => {
      const stored = ['auto', 'composer-2.5'];
      const p = await providerService.createProvider({
        name: 'Cursor Agent CLI',
        type: 'cli',
        command: '/nonexistent/path/to/cursor-agent',
        models: [...stored],
        defaultModel: 'auto',
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      // The thrown message names the binary and the spawn failure, so the user's
      // toast says why — not "Provider not found or not an API type".
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/'\/nonexistent\/path\/to\/cursor-agent models' failed/);
      expect(err.status).toBe(502);
      const after = await providerService.getProviderById(p.id);
      expect(after.models).toEqual(stored);
    });

    it.skipIf(process.platform === 'win32')('treats a prose-only response as a failure, not an empty catalog', async () => {
      // e.g. an auth/upgrade banner printed in place of the list. Persisting []
      // here would silently empty the user's model picker.
      const stored = ['auto', 'composer-2.5'];
      const command = await writeFakeCursor('Please run cursor-agent login first.');
      const p = await providerService.createProvider({
        name: 'Cursor Agent CLI',
        type: 'cli',
        command,
        models: [...stored],
        defaultModel: 'auto',
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(providerService.refreshProviderModels(p.id))
        .rejects.toThrow(/returned no model ids/);
      errSpy.mockRestore();

      const after = await providerService.getProviderById(p.id);
      expect(after.models).toEqual(stored);
    });

    // Regression: the command-keyed cursor branch must sit ABOVE the
    // name-substring branches. When it sat below them, a cursor provider the
    // user renamed "Cursor Claude Opus" matched `name.includes('claude')` first
    // and had Anthropic's 15 static ids persisted onto it — ids cursor-agent
    // rejects — written silently, because the client's gate is command-keyed and
    // showed the Refresh button.
    it.skipIf(process.platform === 'win32')('routes on the command even when the NAME contains another vendor', async () => {
      const command = await writeFakeCursor(SAMPLE);
      for (const name of ['Cursor Claude Opus', 'Cursor Antigravity', 'Cursor Gemini 3.5']) {
        const p = await providerService.createProvider({
          name, type: 'cli', command, models: ['auto'], defaultModel: 'auto',
        });
        const updated = await providerService.refreshProviderModels(p.id);
        expect(updated, `${name}: refresh returned null`).not.toBeNull();
        expect(updated.models, `${name}: got another vendor's catalog`).toContain('gpt-5.3-codex-low');
        expect(updated.models).not.toContain('claude-opus-5');
      }
    });

    it('does not hijack an unrelated provider that merely has "cursor" in its name', async () => {
      // The cursor arm is command-keyed on purpose — "cursor" is an ordinary
      // English word, so a name test would claim a refresh for a provider whose
      // binary knows nothing about `models`.
      const p = await providerService.createProvider({
        name: 'Cursor Notes',
        type: 'cli',
        command: 'some-other-binary',
        models: ['x'],
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      // Falls through to the 'not supported for this CLI provider' throw — 400,
      // not the 502 default, because nothing upstream failed.
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/not supported/i);
      expect(err.status).toBe(400);
    });
  });

  describe('Codex model refresh (`codex app-server`)', () => {
    const writeFakeCodex = async (modelsResponse) => {
      const path = join(TEST_DATA_DIR, 'fake-codex.js');
      const script = `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: ${JSON.stringify(modelsResponse)} }) + '\\n');
    }
  } catch {}
});
`;
      await writeFile(path, script);
      await chmod(path, 0o755);
      return path;
    };

    it.skipIf(process.platform === 'win32')('persists the live catalog for a Codex CLI provider', async () => {
      const fakeCodex = await writeFakeCodex({
        data: [
          { id: 'gpt-6-astra' },
          { id: 'gpt-5.6-sol' },
          { id: 'hidden-model', hidden: true },
        ],
      });
      const p = await providerService.createProvider({
        name: 'Codex CLI',
        type: 'cli',
        command: fakeCodex,
        models: ['gpt-5.3-codex-spark'],
        defaultModel: 'gpt-5.3-codex-spark',
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(withCodexShippedModels(['gpt-6-astra', 'gpt-5.6-sol']));
      const reload = createProviderService({ dataDir: TEST_DATA_DIR, providersFile: 'providers.json' });
      expect((await reload.getProviderById(p.id)).models).toEqual(expect.arrayContaining(['gpt-6.1-terra', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol']));
    });

    it.skipIf(process.platform === 'win32')('refreshes a Codex TUI provider too', async () => {
      const fakeCodex = await writeFakeCodex({
        models: [
          { id: 'gpt-6-astra' },
          { id: 'gpt-5.6-terra' },
        ],
      });
      const p = await providerService.createProvider({
        name: 'Codex TUI',
        type: 'tui',
        command: fakeCodex,
        models: ['gpt-5.3-codex-spark'],
        defaultModel: 'gpt-5.3-codex-spark',
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(withCodexShippedModels(['gpt-6-astra', 'gpt-5.6-terra']));
    });

    it.skipIf(process.platform === 'win32')('refreshes a shipped codex-tui repointed at a wrapper command', async () => {
      const fakeCodex = await writeFakeCodex({
        data: [{ id: 'gpt-6-astra' }, { id: 'gpt-5.6-sol' }],
      });
      const wrapper = join(TEST_DATA_DIR, 'codex-wrap');
      await writeFile(wrapper, `#!/bin/sh\nexec "${fakeCodex}" "$@"\n`);
      await chmod(wrapper, 0o755);

      await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({
        activeProvider: 'codex-tui',
        providers: {
          'codex-tui': {
            id: 'codex-tui', name: 'Codex TUI', type: 'tui',
            command: wrapper, models: ['gpt-5.3-codex-spark'], defaultModel: 'gpt-5.3-codex-spark',
          },
        },
      }, null, 2));

      const updated = await providerService.refreshProviderModels('codex-tui');
      expect(updated, 'the id clause on the TUI arm matches').not.toBeNull();
      expect(updated.models).toEqual(withCodexShippedModels(['gpt-6-astra', 'gpt-5.6-sol']));
    });

    it.skipIf(process.platform !== 'win32')('resolves the Windows codex.cmd shim before refreshing', async () => {
      const fakeCodex = await writeFakeCodex({ data: [{ id: 'gpt-6-astra' }] });
      const shimDir = await mkdtemp(join(tmpdir(), 'portos-codex-shim-'));
      const previousPath = process.env.PATH;
      try {
        const shim = join(shimDir, 'codex.cmd');
        await writeFile(shim, `@echo off\r\nnode "${fakeCodex}" %*\r\n`);
        process.env.PATH = `${shimDir}${delimiter}${previousPath || ''}`;

        const p = await providerService.createProvider({
          name: 'Codex TUI', type: 'tui', command: 'codex',
          models: ['gpt-5.3-codex-spark'], defaultModel: 'gpt-5.3-codex-spark',
        });
        const updated = await providerService.refreshProviderModels(p.id);
        expect(updated.models).toEqual(withCodexShippedModels(['gpt-6-astra']));
      } finally {
        process.env.PATH = previousPath;
        await rm(shimDir, { recursive: true, force: true });
      }
    });

    it('reports a failed codex app-server probe as a refresh failure, leaving the stored list intact', async () => {
      const stored = ['gpt-6-astra', 'gpt-5.6-sol'];
      const p = await providerService.createProvider({
        name: 'Codex CLI',
        type: 'cli',
        command: '/nonexistent/path/to/codex',
        models: [...stored],
        defaultModel: 'gpt-6-astra',
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/codex app-server' failed/);
      const after = await providerService.getProviderById(p.id);
      expect(after.models).toEqual(stored);
    });
  });

  describe('MTPLX model refresh', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('uses the local OpenAI-compatible model endpoint for both OpenCode modes', async () => {
      const fetchSpy = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: 'mtplx' }, { id: 'qwen3.8-mtp' }] }),
      });
      vi.stubGlobal('fetch', fetchSpy);

      for (const [name, type] of [['OpenCode MTPLX', 'cli'], ['OpenCode MTPLX TUI', 'tui']]) {
        const provider = await providerService.createProvider({
          name,
          type,
          command: 'opencode',
          endpoint: 'http://127.0.0.1:8000/v1',
          mtplxBacked: true,
          models: ['stale-model'],
        });
        const updated = await providerService.refreshProviderModels(provider.id);
        expect(updated.models).toEqual(['mtplx', 'qwen3.8-mtp']);
      }

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      for (const [url] of fetchSpy.mock.calls) {
        expect(url).toBe('http://127.0.0.1:8000/v1/models');
      }
    });

    /**
     * The cached-checkpoint half of that refresh.
     *
     * MTPLX loads ONE checkpoint per process and reports only that one, under
     * the slug its launch line minted — so clicking "Refresh Models" after
     * pulling a second checkpoint kept answering with the same lone id, and the
     * new weights were unreachable from the provider's model list. The host
     * injects the on-disk listing (`services/mtplxServerManager.js`).
     *
     * Driven through `refreshProviderModels` — the boundary the route calls —
     * so the PERSISTED record is what proves the behavior.
     */
    describe('cached checkpoints the daemon is not serving', () => {
      const SERVED = 'mtplx-qwen38-27b-optimized-speed';
      const CACHED = 'wang-yang/Ornith-1.0-35B-MTPLX';
      const MTPLX_ENDPOINT = 'http://127.0.0.1:8000/v1';

      let cachedModelIds;
      let hostedService;

      /** The listing a running MTPLX answers with. */
      const servesModels = (ids) => vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: ids.map((id) => ({ id, context_length: 262144 })) }),
      }));

      const seedProvider = (shape = {}) => hostedService.createProvider({
        name: 'MTPLX provider',
        type: 'cli',
        command: 'opencode',
        mtplxBacked: true,
        endpoint: MTPLX_ENDPOINT,
        models: [SERVED],
        ...shape,
      });

      beforeEach(() => {
        // Keyed on the endpoint, the way the real host predicate is: every
        // provider that is not MTPLX's gets `null` and an untouched probe.
        cachedModelIds = vi.fn(async (provider) => (
          provider.endpoint === MTPLX_ENDPOINT ? [SERVED, CACHED] : null
        ));
        hostedService = createProviderService({
          dataDir: TEST_DATA_DIR,
          providersFile: 'providers.json',
          cachedModelIds,
        });
      });

      // Two rows, because there are two dispatch arms: the `mtplxBacked` fetcher
      // (which the test above already pins BOTH OpenCode modes reach) and the
      // generic `api` branch, which the marker never reaches.
      it.each([
        ['an OpenCode wrapper', { type: 'cli', command: 'opencode', mtplxBacked: true }],
        ['the unmarked API record', { type: 'api' }],
      ])('adds them to what %s is serving', async (_label, shape) => {
        servesModels([SERVED]);
        const provider = await seedProvider(shape);
        const updated = await hostedService.refreshProviderModels(provider.id);
        // Served first — it is the one id live right now, so it stays the
        // natural default — then what the daemon has on disk but has not loaded.
        expect(updated.models).toEqual([SERVED, CACHED]);
        // Only the served entry declares a window; guessing one for an unloaded
        // checkpoint would be worse than the caller's own fallback.
        expect(updated.modelContextWindows).toEqual({ [SERVED]: 262144 });
      });

      // The served id and the cached ids are DIFFERENT namespaces — MTPLX
      // answers as a slug its launch line minted, its cache yields HF repo ids —
      // and the slug is the shipped record's `defaultModel`. A stopped daemon
      // must not cost the provider its pin, so a FAILED probe keeps what the
      // record already listed. (A successful one stays authoritative: the
      // delisting cases above still prune.)
      it('reports the cache when the daemon is stopped, keeping the pin it can no longer probe', async () => {
        const provider = await seedProvider({ defaultModel: SERVED });
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
        const updated = await hostedService.refreshProviderModels(provider.id);
        expect(updated.models).toEqual([SERVED, CACHED]);
        expect(updated.models).toContain(updated.defaultModel);
      });

      // The mirror of the case above: when the endpoint DOES answer, its list is
      // the truth, so an id it dropped leaves the record.
      it('drops a delisted model when the daemon answers', async () => {
        const provider = await seedProvider({ models: [SERVED, 'retired-checkpoint'] });
        servesModels([SERVED]);
        const updated = await hostedService.refreshProviderModels(provider.id);
        expect(updated.models).toEqual([SERVED, CACHED]);
      });

      it('rethrows the probe failure when nothing is cached', async () => {
        // The throw-don't-degrade posture `_refreshAPIProviderModels` documents:
        // with no cache to fall back on, an unreachable endpoint must not
        // persist a plausible-looking list over the one already stored.
        const provider = await seedProvider({});
        cachedModelIds.mockResolvedValue([]);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }));
        await expect(hostedService.refreshProviderModels(provider.id)).rejects.toThrow(/503/);
        expect((await hostedService.getProviderById(provider.id)).models).toEqual([SERVED]);
      });

      // A rejection carrying a falsy value is still a failure. Keyed on the
      // outcome rather than the error's truthiness, or this probe reads as a
      // success whose catalog is `undefined` — swallowed instead of rethrown,
      // and treated as authoritative so the record's own ids get pruned.

      it('leaves a provider the host does not claim exactly as the endpoint answered', async () => {
        servesModels(['gpt-example']);
        const provider = await hostedService.createProvider({
          name: 'Other API', type: 'api', endpoint: 'https://api.example.com/v1', models: [],
        });
        expect((await hostedService.refreshProviderModels(provider.id)).models).toEqual(['gpt-example']);
      });

      it('survives a throwing probe rather than failing the refresh', async () => {
        // `mtplx models` runs a subprocess, so it can time out — a refresh that
        // still has the endpoint's answer should report it.
        servesModels([SERVED]);
        const provider = await seedProvider({});
        cachedModelIds.mockRejectedValue(new Error('`mtplx models` timed out'));
        expect((await hostedService.refreshProviderModels(provider.id)).models).toEqual([SERVED]);
      });
    });
  });

  describe('OrcaRouter model refresh and sibling-key resolution', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('uses the sibling API key for OpenCode CLI/TUI model refresh without persisting it on wrappers', async () => {
      const fetchSpy = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: 'orcarouter/auto' }, { id: 'anthropic/claude-sonnet-4.6' }] }),
      });
      vi.stubGlobal('fetch', fetchSpy);

      await providerService.createProvider({
        id: 'orcarouter',
        name: 'OrcaRouter',
        type: 'api',
        endpoint: 'https://api.orcarouter.ai/v1',
        apiKey: 'sk-orca-example',
      });
      const wrapper = await providerService.createProvider({
        id: 'opencode-orcarouter',
        name: 'OpenCode OrcaRouter',
        type: 'cli',
        command: 'opencode',
        endpoint: 'https://api.orcarouter.ai/v1',
        orcarouterBacked: true,
        models: ['orcarouter/auto'],
      });

      const resolved = await providerService.getProviderById(wrapper.id);
      expect(resolved.apiKey).toBe('sk-orca-example');
      expect(Object.keys(resolved)).not.toContain('apiKey');

      const updated = await providerService.refreshProviderModels(wrapper.id);
      expect(updated.models).toEqual(['orcarouter/auto', 'anthropic/claude-sonnet-4.6']);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.orcarouter.ai/v1/models',
        expect.objectContaining({ headers: { Authorization: 'Bearer sk-orca-example' } }),
      );

      const stored = (await providerService.getAllProviders()).providers.find(p => p.id === wrapper.id);
      expect(stored.apiKey).toBe('');
      expect(stored.models).toEqual(['orcarouter/auto', 'anthropic/claude-sonnet-4.6']);
    });
  });

  describe('_refreshAPIProviderModels — network layer', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('uses data.models shape for Ollama endpoint', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ models: [{ name: 'llama3.2' }, { name: 'mistral' }] }),
      }));

      const p = await providerService.createProvider({
        name: 'Ollama',
        type: 'api',
        endpoint: 'http://localhost:11434',
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(['llama3.2', 'mistral']);
    });

    it('uses data.data shape for generic OpenAI-compatible endpoint', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: 'model-a' }, { id: 'model-b' }] }),
      }));

      const p = await providerService.createProvider({
        name: 'Generic API',
        type: 'api',
        endpoint: 'https://api.generic.com/v1',
        apiKey: 'sk-key',
        // custom (non-allowlisted) host + secret ⇒ requires explicit opt-in
        allowCustomEndpoint: true,
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual(['model-a', 'model-b']);
    });

    it('throws the reason when the generic endpoint rejects (timeout / unreachable)', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('The operation was aborted.', 'TimeoutError')));

      const p = await providerService.createProvider({
        name: 'Unreachable API',
        type: 'api',
        endpoint: 'https://dead.example.com/v1',
      });

      // Surfaced, not collapsed to null — `null` means "no refreshable branch
      // matched" and the route renders it as "Provider not found or not an API
      // type", which is false here: the provider exists and IS an API type.
      // Pairs with the next test: a FAILED fetch throws, a legitimately EMPTY
      // one persists. Those two must never share a return value.
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(502);
    });

    it('persists a legitimately empty model list rather than treating it as a failed fetch', async () => {
      // The last installed Ollama model was just deleted — /api/tags succeeds
      // with zero entries. This must NOT collapse into the same `null` result
      // as an unreachable endpoint, or a deleted model stays stuck in the
      // provider's persisted list forever.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ models: [] }),
      }));

      const p = await providerService.createProvider({
        name: 'Ollama',
        type: 'api',
        endpoint: 'http://localhost:11434',
        models: ['llama3.2'], // stale — the model was just deleted
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated).not.toBeNull();
      expect(updated.models).toEqual([]);
    });

    it('accepts bare-string data entries and throws on entries with no usable id', async () => {
      // Some OpenAI-compatible servers emit `data: ["model-a"]` rather than
      // `data: [{ id: 'model-a' }]`. Mapping `m.id` blindly persisted
      // `[undefined]` — a plausible-looking, unusable catalog.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: ['model-a', { name: 'model-b' }] }),
      }));
      const ok = await providerService.createProvider({
        name: 'Bare List API', type: 'api', endpoint: 'https://api.generic.com/v1', allowCustomEndpoint: true,
      });
      expect((await providerService.refreshProviderModels(ok.id)).models).toEqual(['model-a', 'model-b']);

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ object: 'model' }] }),
      }));
      const bad = await providerService.createProvider({
        name: 'Idless API', type: 'api', endpoint: 'https://api.generic.com/v1', models: ['model-a'], allowCustomEndpoint: true,
      });
      const err = await providerService.refreshProviderModels(bad.id).catch(e => e);
      expect(err.message).toMatch(/no usable model id/);
      expect((await providerService.getProviderById(bad.id)).models).toEqual(['model-a']);
    });

    it('normalizes object entries under "models" the same way as "data"', async () => {
      // A non-Ollama gateway keying `models` with objects used to persist the raw
      // objects as if they were model ids.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ models: [{ id: 'model-a' }, 'model-b', { model: 'model-c' }] }),
      }));
      const ok = await providerService.createProvider({
        name: 'Models Key API', type: 'api', endpoint: 'https://api.generic.com/v1', allowCustomEndpoint: true,
      });
      expect((await providerService.refreshProviderModels(ok.id)).models).toEqual(['model-a', 'model-b', 'model-c']);

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ models: [null] }),
      }));
      const bad = await providerService.createProvider({
        name: 'Null Models API', type: 'api', endpoint: 'https://api.generic.com/v1', models: ['model-a'], allowCustomEndpoint: true,
      });
      const err = await providerService.refreshProviderModels(bad.id).catch(e => e);
      expect(err.message).toMatch(/"models" entries with no usable model id/);
      expect((await providerService.getProviderById(bad.id)).models).toEqual(['model-a']);
    });

    it('records each model’s declared context window alongside the id list', async () => {
      // Without this the whole catalog fell through to the blanket 128K
      // assumption, so a 1M-context model was budgeted — and manuscripts were
      // CHUNKED — as if it were an eighth the size.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { id: 'stealth/ox-alpha', context_length: 1_000_000 },
            { id: 'openrouter/auto' },
          ],
        }),
      }));
      const p = await providerService.createProvider({
        name: 'Gateway API', type: 'api', endpoint: 'https://api.generic.com/v1', allowCustomEndpoint: true,
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated.models).toEqual(['stealth/ox-alpha', 'openrouter/auto']);
      expect(updated.modelContextWindows).toEqual({ 'stealth/ox-alpha': 1_000_000 });
      expect((await providerService.getProviderById(p.id)).modelContextWindows)
        .toEqual({ 'stealth/ox-alpha': 1_000_000 });
    });

    it('merges a partial catalog per model instead of replacing the whole map', async () => {
      // Catalogs are inconsistent about declaring `context_length`. A listing
      // that declares it for one model says NOTHING about the others — wiping
      // them would drop those back to the assumed 128K one refresh later, which
      // is the bug this whole feature exists to fix.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: 'a', context_length: 512_000 }, { id: 'b' }] }),
      }));
      const p = await providerService.createProvider({
        name: 'Partial API',
        type: 'api',
        endpoint: 'https://api.generic.com/v1',
        allowCustomEndpoint: true,
        // `b' was learned earlier; `gone' is no longer in the catalog.
        modelContextWindows: { a: 128_000, b: 1_000_000, gone: 64_000 },
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated.modelContextWindows).toEqual({ a: 512_000, b: 1_000_000 });
    });

    it('keeps previously-learned windows when a later catalog declares none', async () => {
      // "The listing said nothing about context" is UNKNOWN, not "no model has
      // a window" — erasing the map on an id-only listing would silently drop a
      // 1M model back to the assumed 128K.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: 'model-a' }] }),
      }));
      const p = await providerService.createProvider({
        name: 'Forgetful API',
        type: 'api',
        endpoint: 'https://api.generic.com/v1',
        allowCustomEndpoint: true,
        modelContextWindows: { 'model-a': 400_000 },
      });

      const updated = await providerService.refreshProviderModels(p.id);
      expect(updated.models).toEqual(['model-a']);
      expect(updated.modelContextWindows).toEqual({ 'model-a': 400_000 });
    });

    it('throws and leaves the stored list untouched when a 200 body is not JSON', async () => {
      // A captive portal / login page / proxy error served as HTTP 200. Degrading
      // to `[]` here emptied the model dropdown while the UI toasted "Models
      // refreshed" — indistinguishable from the legitimately-empty case above.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0'); },
      }));

      const p = await providerService.createProvider({
        name: 'Garbled API',
        type: 'api',
        endpoint: 'https://api.generic.com/v1',
        models: ['model-a', 'model-b'],
        allowCustomEndpoint: true,
      });

      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(502);
      expect(err.message).toMatch(/not valid JSON/);
      expect((await providerService.getProviderById(p.id)).models).toEqual(['model-a', 'model-b']);
    });

    it('throws and leaves the stored list untouched when a 200 body has no recognizable shape', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ object: 'error', message: 'invalid api key' }),
      }));

      const p = await providerService.createProvider({
        name: 'Shapeless API',
        type: 'api',
        endpoint: 'https://api.generic.com/v1',
        models: ['model-a'],
        allowCustomEndpoint: true,
      });

      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(502);
      expect(err.message).toMatch(/data.*models/);
      expect((await providerService.getProviderById(p.id)).models).toEqual(['model-a']);
    });
  });

  describe('reserved-key prototype safety (#2521)', () => {
    it('does not resolve Object.prototype members as existing providers', async () => {
      // The providers map is null-prototyped on load, so a keyed lookup for an
      // inherited member returns "not found" rather than a truthy prototype fn.
      for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
        expect(await providerService.getProviderById(key)).toBeNull();
        expect(await providerService.setActiveProvider(key)).toBeNull();
        expect(await providerService.updateProvider(key, { name: 'x' })).toBeNull();
        expect(await providerService.deleteProvider(key)).toBe(false);
      }
      const { activeProvider } = await providerService.getAllProviders();
      expect(['__proto__', 'constructor', 'toString', 'hasOwnProperty']).not.toContain(activeProvider);
    });
  });

  describe.skipIf(process.platform === 'win32')('providers.json file permissions (#18129)', () => {
    it('writes new files and tightens existing world-readable providers.json to 0o600', async () => {
      const providersPath = join(TEST_DATA_DIR, 'providers.json');
      await providerService.createProvider({ id: 'p1', name: 'P1', type: 'api', apiKey: 'secret' });
      expect((await stat(providersPath)).mode & 0o777).toBe(0o600);

      await chmod(providersPath, 0o644);
      expect((await stat(providersPath)).mode & 0o777).toBe(0o644);

      await providerService.updateProvider('p1', { name: 'P1 Updated' });
      expect((await stat(providersPath)).mode & 0o777).toBe(0o600);
    });
  });
});

describe('isOllamaBackedProvider', () => {
  it('matches the built-in ollama API provider by id, regardless of endpoint/envVars', () => {
    expect(isOllamaBackedProvider({ id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1', envVars: {} })).toBe(true);
  });

  it('matches an api-type provider whose endpoint points at an Ollama daemon', () => {
    expect(isOllamaBackedProvider({ id: 'local-llm', type: 'api', endpoint: 'http://192.168.1.5:11434/v1' })).toBe(true);
    expect(isOllamaBackedProvider({ id: 'renamed', type: 'api', endpoint: 'https://my-ollama-box.example.com/v1' })).toBe(true);
  });

  it('matches a cli/tui provider carrying the ollamaBacked marker or an Ollama ANTHROPIC_BASE_URL', () => {
    expect(isOllamaBackedProvider({ id: 'claude-ollama', type: 'tui', ollamaBacked: true })).toBe(true);
    expect(isOllamaBackedProvider({ id: 'claude', type: 'cli', envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' } })).toBe(true);
  });

  it('does not match a cloud provider with an unrelated endpoint', () => {
    expect(isOllamaBackedProvider({ id: 'anthropic', type: 'api', endpoint: 'https://api.anthropic.com' })).toBe(false);
    expect(isOllamaBackedProvider({ id: 'openai', type: 'api', endpoint: 'https://api.openai.com/v1' })).toBe(false);
  });

  it('handles missing/null provider input without throwing', () => {
    expect(isOllamaBackedProvider(null)).toBe(false);
    expect(isOllamaBackedProvider(undefined)).toBe(false);
    expect(isOllamaBackedProvider({})).toBe(false);
  });
});
