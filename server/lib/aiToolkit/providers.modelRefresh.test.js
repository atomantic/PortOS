import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProviderService } from './providers.js';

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
});
