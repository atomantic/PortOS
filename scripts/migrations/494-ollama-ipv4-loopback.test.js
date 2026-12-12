import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './494-ollama-ipv4-loopback.js';

describe('migration 494 - Ollama IPv4 loopback', () => {
  let rootDir;
  let providersPath;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'migration-494-'));
    await mkdir(join(rootDir, 'data'));
    providersPath = join(rootDir, 'data/providers.json');
  });

  afterEach(async () => rm(rootDir, { recursive: true, force: true }));

  it('moves only the exact shipped flat endpoints, preserving the rest of the provider document', async () => {
    const openCodeConfig = {
      permission: 'ask',
      provider: {
        ollama: { name: 'Local', options: { baseURL: 'http://localhost:11434/v1', timeout: 2000 } },
        other: { options: { baseURL: 'http://localhost:11434/v1' } },
      },
    };
    const doc = {
      activeProvider: 'ollama',
      providers: {
        ollama: { endpoint: 'http://localhost:11434/v1', models: ['example-model'], enabled: true },
        'codex-ollama': { endpoint: 'http://localhost:11434' },
        'claude-ollama-tui': { envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' } },
        'opencode-ollama': { envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeConfig), OTHER: 'example' } },
        'other-host': { endpoint: 'http://example.com:11434/v1' },
        'other-port': { endpoint: 'http://localhost:11435/v1' },
        'other-path': { endpoint: 'http://localhost:11434/custom' },
        'already-ipv4': {
          endpoint: 'http://127.0.0.1:11434/v1',
          envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
        },
        'custom-claude': { envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434/custom' } },
        'custom-opencode': {
          envVars: { OPENCODE_CONFIG_CONTENT: '{ "provider": { "ollama": { "options": { "baseURL": "http://localhost:11435/v1" } } } }' },
        },
        'malformed-opencode': { envVars: { OPENCODE_CONFIG_CONTENT: 'not json' } },
      },
    };
    await writeFile(providersPath, JSON.stringify(doc));

    expect(await migration.up({ rootDir })).toEqual({ updated: 4 });
    const first = await readFile(providersPath, 'utf8');
    const expected = structuredClone(doc);
    expected.providers.ollama.endpoint = 'http://127.0.0.1:11434/v1';
    expected.providers['codex-ollama'].endpoint = 'http://127.0.0.1:11434';
    expected.providers['claude-ollama-tui'].envVars.ANTHROPIC_BASE_URL = 'http://127.0.0.1:11434';
    openCodeConfig.provider.ollama.options.baseURL = 'http://127.0.0.1:11434/v1';
    expected.providers['opencode-ollama'].envVars.OPENCODE_CONFIG_CONTENT = JSON.stringify(openCodeConfig);
    expect(JSON.parse(first)).toEqual(expected);

    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(await readFile(providersPath, 'utf8')).toBe(first);
  });

  it('skips an absent provider document', async () => {
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    await expect(readFile(providersPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
