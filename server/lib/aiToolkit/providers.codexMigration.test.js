import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderService } from './providers.js';
import { CODEX_SHIPPED_MODELS } from './internal/codexShippedModels.js';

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

describe('Codex provider auto-migration', () => {
    const CODEX_SENTINEL = 'codex-configured-default';

    const writeProvidersFile = async (data) => {
      await writeFile(
        join(TEST_DATA_DIR, 'providers.json'),
        JSON.stringify(data, null, 2)
      );
    };

    const readProvidersFile = async () => {
      const { readFile } = await import('node:fs/promises');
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
      expect(codex.defaultModel).toBe('gpt-6.1-terra');
      expect(codex.lightModel).toBe('gpt-6-luna');
      expect(codex.mediumModel).toBe('gpt-6.1-terra');
      expect(codex.heavyModel).toBe('gpt-6.2-sol');
      expect(codex.ultraModel).toBe('gpt-6.3-astra');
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
      expect(codexTui.defaultModel).toBe('gpt-6.1-terra');
      expect(codexTui.lightModel).toBe('gpt-6-luna');
      expect(codexTui.mediumModel).toBe('gpt-6.1-terra');
      expect(codexTui.heavyModel).toBe('gpt-6.2-sol');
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
      expect(codex.ultraModel).toBe('gpt-6.3-astra');
      const onDisk = await readProvidersFile();
      expect(onDisk.providers.codex).toMatchObject({ models: CODEX_SHIPPED_MODELS, ultraModel: 'gpt-6.3-astra' });
    });

    it.each([
      ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
      ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'],
      ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'],
      ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'],
      ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'],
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
      expect(codex.ultraModel).toBe('gpt-6.3-astra');
    });

    it('re-points retired shipped Codex tier pins on a live-refreshed catalog without touching that catalog or user pins', async () => {
      const models = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'];
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            contextWindow: 1000000,
            models: [...models],
            defaultModel: 'gpt-5.6-terra',
            lightModel: 'gpt-5.6-sol',
            mediumModel: 'gpt-5.6-terra',
            heavyModel: 'gpt-5.6-sol',
            ultraModel: 'gpt-6-astra',
          },
        },
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual(models);
      expect(codex.defaultModel).toBe('gpt-6.1-terra');
      expect(codex.mediumModel).toBe('gpt-6.1-terra');
      expect(codex.heavyModel).toBe('gpt-6.2-sol');
      // A retired pin on a tier PortOS never shipped it for is the user's own choice.
      expect(codex.lightModel).toBe('gpt-5.6-sol');
      expect(codex.ultraModel).toBe('gpt-6-astra');
    });

    it.each([
      ['the catalog still lists the retired pins', ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-5.6-terra', 'gpt-5.6-sol']],
      ['the replacements are not listed', ['gpt-6.3-astra']],
    ])('keeps prior shipped Codex pins when %s', async (_case, models) => {
      await writeProvidersFile({
        activeProvider: 'codex',
        providers: {
          codex: {
            id: 'codex',
            name: 'Codex CLI',
            type: 'cli',
            command: 'codex',
            contextWindow: 1000000,
            models: [...models],
            defaultModel: 'gpt-5.6-terra',
            mediumModel: 'gpt-5.6-terra',
            heavyModel: 'gpt-5.6-sol',
          },
        },
      });

      const codex = await providerService.getProviderById('codex');
      expect(codex.models).toEqual(models);
      expect(codex.defaultModel).toBe('gpt-5.6-terra');
      expect(codex.mediumModel).toBe('gpt-5.6-terra');
      expect(codex.heavyModel).toBe('gpt-5.6-sol');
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
      expect(antigravity.models).toContain('gemini-helium-medium');
      expect(antigravity.models).toContain('claude-sonnet-5-5-high');
      expect(antigravity.defaultModel).toBe('gemini-4-neon-medium');
      expect(antigravity.lightModel).toBe('gemini-helium-medium');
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
      expect(antigravity.models).toContain('gemini-helium-medium');
      expect(antigravity.models).not.toContain('gemini-3.6-flash-high');
      expect(antigravity.defaultModel).toBe('gemini-4-neon-medium');
      expect(antigravity.lightModel).toBe('gemini-helium-medium');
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
      expect(antigravity.models).toContain('gemini-helium-medium');
      expect(antigravity.models).not.toContain('gemini-3.7-flash-high');
      expect(antigravity.defaultModel).toBe('gemini-4-neon-medium');
      expect(antigravity.lightModel).toBe('gemini-helium-medium');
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
      expect(provider.models).toEqual(['antigravity-configured-default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high']);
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
      expect(provider.models).toEqual(['antigravity-configured-default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high']);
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
      expect(provider.models).not.toContain('gemini-pro-orchestrator-argon');
      expect(provider.models).not.toContain('gemini-pro-orchestrator-g1-pro');
      expect(provider.defaultModel).toBe('gemini-4-argon-high');
      expect(provider.lightModel).toBe('gemini-helium-medium');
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
        'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon',
      ]));
      expect(provider.models).not.toContain('gemini-pro-orchestrator-g1-pro');
      expect(provider.defaultModel).toBe('gemini-4-neon-high');
      expect(provider.lightModel).toBe('gemini-3.8-flash-low');
      expect(provider.mediumModel).toBe('gemini-4-neon-medium');
      expect(provider.heavyModel).toBe('gemini-4-argon-high');
      expect(provider.ultraModel).toBe('gemini-4-neon-xhigh');
    });

    const FLASH_ERA_SEED = [
      'antigravity-configured-default',
      'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
      'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
      'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low',
      'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
      'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon',
      'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
      'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
      'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
      'gpt-oss-120b-medium',
    ];
    const loadAntigravity = async (type, overrides) => {
      const id = `antigravity-${type}`;
      await writeProvidersFile({
        activeProvider: id,
        providers: {
          [id]: {
            id, name: 'Antigravity', type, command: 'agy', contextWindow: 1048576,
            defaultModel: 'gemini-4-neon-medium', lightModel: 'gemini-3.8-flash-medium',
            mediumModel: 'gemini-4-neon-medium', heavyModel: 'gemini-4-neon-high', ultraModel: 'gemini-4-neon-xhigh',
            ...overrides,
          },
        },
      });
      return providerService.getProviderById(id);
    };

    it.each(['cli', 'tui'])('moves an untouched Gemini 3.8 Flash-era Antigravity %s seed to the current catalog and light pin', async (type) => {
      const provider = await loadAntigravity(type, { models: FLASH_ERA_SEED });
      expect(provider.models).toEqual(['antigravity-configured-default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high']);
      expect(provider).toMatchObject({
        defaultModel: 'gemini-4-neon-medium', lightModel: 'gemini-helium-medium', mediumModel: 'gemini-4-neon-medium',
        heavyModel: 'gemini-4-neon-high', ultraModel: 'gemini-4-neon-xhigh',
      });
    });

    it('re-points the retired shipped light pin on a live-refreshed catalog without touching that catalog', async () => {
      const models = ['antigravity-configured-default', 'gemini-4-neon-medium', 'gemini-helium-medium'];
      const provider = await loadAntigravity('cli', { models, heavyModel: 'gemini-4-argon-high' });
      expect(provider.models).toEqual(models);
      expect(provider.lightModel).toBe('gemini-helium-medium');
      // A retired pin PortOS never shipped is the user's own choice.
      expect(provider.heavyModel).toBe('gemini-4-argon-high');
    });

    it.each([
      ['the catalog still lists it', ['gemini-3.8-flash-medium', 'gemini-helium-medium']],
      ['the replacement is not listed', ['gemini-4-neon-medium']],
    ])('keeps the shipped light pin while %s', async (_case, models) => {
      const provider = await loadAntigravity('cli', { models });
      expect(provider.models).toEqual(models);
      expect(provider.lightModel).toBe('gemini-3.8-flash-medium');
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
});
