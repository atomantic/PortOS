import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createProviderService } from './providers.js';
import { withCodexShippedModels } from './internal/codexShippedModels.js';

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

describe('endpoint guard and redirect blocking in catalog probes', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('blocks secret-bearing metadata URL with ollama substring before any fetch in refreshProviderModels', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const p = await providerService.createProvider({
        name: 'Ollama Metadata',
        type: 'api',
        endpoint: 'http://169.254.169.254/ollama',
        apiKey: 'dummy-test-key',
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(400);
      expect(err.message).toMatch(/metadata/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('blocks keyless metadata URL with :11434 before any fetch in refreshProviderModels', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const p = await providerService.createProvider({
        name: 'Keyless Ollama Metadata',
        type: 'api',
        endpoint: 'http://169.254.169.254:11434',
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(400);
      expect(err.message).toMatch(/metadata/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('blocks keyless metadata and non-http URLs before fetch in testProvider', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      for (const endpoint of [
        'http://169.254.169.254/latest',
        'http://[::ffff:169.254.169.254]/v1',
        'file:///etc/passwd',
      ]) {
        const p = await providerService.createProvider({
          name: `Blocked ${endpoint}`,
          type: 'api',
          endpoint,
        });
        const result = await providerService.testProvider(p.id);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/^Endpoint blocked:/);
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('blocks keyless metadata URL before fetch in _fetchOllamaToolCapableModels', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const p = await providerService.createProvider({
        name: 'Claude Ollama Metadata',
        type: 'cli',
        command: 'claude',
        ollamaBacked: true,
        envVars: { ANTHROPIC_BASE_URL: 'http://169.254.169.254' },
      });

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = await providerService.refreshProviderModels(p.id).catch(e => e);
      errSpy.mockRestore();

      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(400);
      expect(err.message).toMatch(/metadata/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects 302 redirects during testProvider and model refresh without contacting the redirect target', async () => {
      let redirectTargetHits = 0;
      const targetServer = createServer((req, res) => {
        redirectTargetHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url?.endsWith('/api/tags')) {
          res.end(JSON.stringify({ models: [{ name: 'leaked-ollama-model' }] }));
          return;
        }
        res.end(JSON.stringify({ data: [{ id: 'leaked-model' }] }));
      });
      await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
      const targetPort = targetServer.address().port;

      const redirectorServer = createServer((req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}${req.url}` });
        res.end();
      });
      await new Promise((resolve) => redirectorServer.listen(0, '127.0.0.1', resolve));
      const redirectorPort = redirectorServer.address().port;

      try {
        const apiProvider = await providerService.createProvider({
          name: 'Redirecting API',
          type: 'api',
          endpoint: `http://127.0.0.1:${redirectorPort}/v1`,
        });
        const ollamaApiProvider = await providerService.createProvider({
          name: 'Redirecting Ollama API',
          type: 'api',
          endpoint: `http://127.0.0.1:${redirectorPort}/ollama`,
        });
        const ollamaCliProvider = await providerService.createProvider({
          name: 'Redirecting Claude Ollama',
          type: 'cli',
          command: 'claude',
          ollamaBacked: true,
          envVars: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${redirectorPort}` },
        });

        const testResult = await providerService.testProvider(apiProvider.id);
        expect(testResult.success).toBe(false);
        expect(redirectTargetHits).toBe(0);

        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(providerService.refreshProviderModels(apiProvider.id)).rejects.toThrow();
        await expect(providerService.refreshProviderModels(ollamaApiProvider.id)).rejects.toThrow();
        await expect(providerService.refreshProviderModels(ollamaCliProvider.id)).rejects.toThrow();
        errSpy.mockRestore();

        expect(redirectTargetHits).toBe(0);
      } finally {
        await new Promise((resolve) => redirectorServer.close(resolve));
        await new Promise((resolve) => targetServer.close(resolve));
      }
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
