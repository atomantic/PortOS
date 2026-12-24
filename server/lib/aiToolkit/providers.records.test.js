import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderService, isOllamaBackedProvider } from './providers.js';
import { providerCreateSchema, providerSchema } from './validation.js';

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
    expect(await providerService.getActiveProvider()).toBeNull();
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

it.each([
    ['solo', 'solo', null],
    ['example', 'example-tui', null],
    ['example-tui', 'example', null],
    ['solo', 'example', 'solo'],
  ])('with default %s, deleting %s leaves default %s after a reload', async (activeProvider, deleted, expected) => {
    const mode = { command: 'example', enabled: true };
    await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider, providers: {
      other: { id: 'other', name: 'Other', type: 'api', enabled: true },
      solo: { id: 'solo', name: 'Solo', type: 'api', enabled: true },
      example: { ...mode, id: 'example', name: 'Example CLI', type: 'cli' },
      'example-tui': { ...mode, id: 'example-tui', name: 'Example TUI', type: 'tui' },
    } }));

    await providerService.deleteProvider(deleted);

    const reload = createProviderService({ dataDir: TEST_DATA_DIR, providersFile: 'providers.json' });
    expect((await reload.getAllProviders()).activeProvider).toBe(expected);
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

it('tags duplicate ids as a 409 PROVIDER_EXISTS conflict, including a colliding dual-mode sibling', async () => {
    await providerService.createProvider({ name: 'Dup', id: 'dup-agent', type: 'cli', command: 'x' });
    await expect(providerService.createProvider({ name: 'Dup', id: 'dup-agent', type: 'cli', command: 'x' }))
      .rejects.toMatchObject({ status: 409, code: 'PROVIDER_EXISTS' });
    await providerService.createProvider({ name: 'Dup Two', id: 'dup-two-tui', type: 'tui', command: 'x' });
    await expect(providerService.createProviderModes({ name: 'Dup Two', type: 'cli', command: 'x', modes: { cli: {}, tui: {} } }))
      .rejects.toMatchObject({ status: 409, code: 'PROVIDER_EXISTS' });
  });

  it('derives a clean slug id from the name and rejects names with no letter or digit', async () => {
    const created = await providerService.createProvider({ name: '  --My  Provider!! ', type: 'cli', command: 'x' });
    expect(created.id).toBe('my-provider');
    for (const name of ['!!!', '---']) {
      await expect(providerService.createProvider({ name, type: 'cli', command: 'x' }))
        .rejects.toMatchObject({ status: 400, code: 'INVALID_PROVIDER_ID' });
    }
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

  describe('isOllamaBackedProvider', () => {
    it.each([
      ['built-in ollama API provider by id', { id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1', envVars: {} }, true],
      ['api provider with localhost Ollama port', { id: 'local-llm', type: 'api', endpoint: 'http://192.168.1.5:11434/v1' }, true],
      ['api provider with ollama hostname', { id: 'renamed', type: 'api', endpoint: 'https://my-ollama-box.example.com/v1' }, true],
      ['tui provider with ollamaBacked marker', { id: 'claude-ollama', type: 'tui', ollamaBacked: true }, true],
      ['cli provider with Ollama ANTHROPIC_BASE_URL', { id: 'claude', type: 'cli', envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' } }, true],
      ['cloud anthropic provider', { id: 'anthropic', type: 'api', endpoint: 'https://api.anthropic.com' }, false],
      ['cloud openai provider', { id: 'openai', type: 'api', endpoint: 'https://api.openai.com/v1' }, false],
      ['null input', null, false],
      ['undefined input', undefined, false],
      ['empty object', {}, false],
    ])('classifies %s as %s', (_label, input, expected) => {
      expect(isOllamaBackedProvider(input)).toBe(expected);
    });
  });

  describe('createProviderService({ resolveCompositeProvider }) (#7564)', () => {
    beforeEach(async () => {
      await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({
        activeProvider: 'claude-code',
        providers: { 'claude-code': { id: 'claude-code', name: 'Claude', type: 'cli', command: 'claude', enabled: true, models: [] } },
      }));
    });

    it('hands only an unstored composite id to the resolver, and never a preset lookup', async () => {
      const materialized = { id: 'pi.tui@nvidia-nim', type: 'tui', command: 'pi', enabled: true };
      const resolveCompositeProvider = vi.fn(async (id) => (id === 'pi.tui@nvidia-nim' ? materialized : null));
      const service = createProviderService({ dataDir: TEST_DATA_DIR, resolveCompositeProvider });

      await expect(service.getProviderById('claude-code')).resolves.toMatchObject({ id: 'claude-code' });
      await expect(service.getProviderById('no-such-preset')).resolves.toBeNull();
      expect(resolveCompositeProvider).not.toHaveBeenCalled();

      await expect(service.getProviderById('pi.tui@nvidia-nim')).resolves.toBe(materialized);
      await expect(service.getProviderById('claude.cli@nowhere')).resolves.toBeNull();
      expect(resolveCompositeProvider.mock.calls.map(([id]) => id)).toEqual(['pi.tui@nvidia-nim', 'claude.cli@nowhere']);
      await expect(service.getProviderById('pi.gui@x')).resolves.toBeNull();
      await expect(service.getProviderById('direct.api@ollama+corp-auth')).resolves.toBeNull();
      expect(resolveCompositeProvider).toHaveBeenCalledTimes(2);
    });

    it('keeps the stored map authoritative: a composite never appears in the list, and cannot become active', async () => {
      const service = createProviderService({ dataDir: TEST_DATA_DIR, resolveCompositeProvider: async () => ({ id: 'pi.tui@nvidia-nim', type: 'tui' }) });
      const { providers } = await service.getAllProviders();
      expect(providers.map((p) => p.id)).toEqual(['claude-code']);
      await expect(service.setActiveProvider('pi.tui@nvidia-nim')).resolves.toBeNull();
      expect((await service.getActiveProvider()).id).toBe('claude-code');
    });

    it('answers as before with no resolver configured', async () => {
      const service = createProviderService({ dataDir: TEST_DATA_DIR });
      await expect(service.getProviderById('pi.tui@nvidia-nim')).resolves.toBeNull();
    });
  });

  describe('preset structural keys and downgrade compatibility (#7565)', () => {
    const PRESET = {
      id: 'claude-local', name: 'Claude · local', type: 'cli', command: 'claude', args: ['--print'], enabled: true, models: ['example-llama'],
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' }, secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
      harnessId: 'claude', method: 'cli', serviceId: 'ollama', catalogNarrowing: ['example-llama'], credentialBootstrapId: null,
    };

    beforeEach(async () => {
      await writeFile(join(TEST_DATA_DIR, 'providers.json'), JSON.stringify({ activeProvider: 'claude-local', providers: { 'claude-local': PRESET } }));
    });

    it('loads, executes and round-trips with preset keys intact', async () => {
      const service = createProviderService({ dataDir: TEST_DATA_DIR, providersCacheTtlMs: 0 });
      expect(await service.getProviderById('claude-local')).toMatchObject({ harnessId: 'claude', method: 'cli', serviceId: 'ollama', catalogNarrowing: ['example-llama'] });
      expect(await service.getActiveProvider()).toMatchObject({ id: 'claude-local', command: 'claude' });
      await service.updateProvider('claude-local', { effort: 'high' });
      const written = JSON.parse(await readFile(join(TEST_DATA_DIR, 'providers.json'), 'utf8')).providers['claude-local'];
      expect(written).toMatchObject({ effort: 'high', harnessId: 'claude', method: 'cli', serviceId: 'ollama' });
    });

    it('is created with preset keys only when named, so an ordinary create stays byte-identical', async () => {
      const service = createProviderService({ dataDir: TEST_DATA_DIR, providersCacheTtlMs: 0 });
      const derived = await service.createProvider({ ...PRESET, id: 'derived', credentialBootstrapId: 'corp-auth' });
      expect(derived).toMatchObject({ harnessId: 'claude', method: 'cli', serviceId: 'ollama', catalogNarrowing: ['example-llama'], credentialBootstrapId: 'corp-auth' });
      const legacy = await service.createProvider({ id: 'legacy', name: 'Legacy', type: 'cli', command: 'claude' });
      for (const key of ['harnessId', 'method', 'serviceId', 'catalogNarrowing', 'credentialBootstrapId']) expect(legacy).not.toHaveProperty(key);
    });

    it('accepts preset keys, drops unknown keys, and refuses malformed structural keys', () => {
      const parsed = providerSchema.safeParse({ ...PRESET, aKeyFromALaterRelease: { nested: true } });
      expect(parsed.success).toBe(true);
      expect(parsed.data).toMatchObject({ harnessId: 'claude', method: 'cli', serviceId: 'ollama', catalogNarrowing: ['example-llama'], credentialBootstrapId: null });
      expect(parsed.data).not.toHaveProperty('aKeyFromALaterRelease');
      expect(providerSchema.partial().safeParse({ aKeyFromALaterRelease: 1, effort: 'high' }).success).toBe(true);
      expect(providerCreateSchema.safeParse(PRESET).success).toBe(true);
      for (const bad of [{ harnessId: 'Claude Code' }, { method: 'gui' }, { serviceId: 'nim@home' }]) {
        expect(providerSchema.safeParse({ ...PRESET, ...bad }).success).toBe(false);
      }
    });
  });
});
