import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import migration from './489-nodecode-providers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REFERENCE_PROVIDERS = JSON.parse(readFileSync(resolve(HERE, '../../data.reference/providers.json'), 'utf-8')).providers;

const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf-8'));

describe('migration 489 - Nodecode providers', () => {
  let rootDir;
  let providersPath;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-489-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    providersPath = join(rootDir, 'data/providers.json');
  });

  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('adds disabled presets matching data.reference without changing the active provider', async () => {
    writeJson(providersPath, {
      activeProvider: 'claude-code',
      providers: { 'claude-code': { id: 'claude-code', type: 'cli', command: 'claude' } },
    });

    await migration.up({ rootDir });
    const out = readJson(providersPath);
    const api = out.providers.nodecode;
    const cli = out.providers['opencode-nodecode'];
    const tui = out.providers['opencode-nodecode-tui'];

    expect(api).toEqual(REFERENCE_PROVIDERS.nodecode);
    expect(cli).toEqual(REFERENCE_PROVIDERS['opencode-nodecode']);
    expect(tui).toEqual(REFERENCE_PROVIDERS['opencode-nodecode-tui']);
    // Wrappers stay keyless on disk; the sibling API key attaches at spawn time.
    expect(JSON.parse(cli.envVars.OPENCODE_CONFIG_CONTENT).provider.nodecode.options.apiKey).toBeUndefined();
    expect(JSON.parse(tui.envVars.OPENCODE_CONFIG_CONTENT).provider.nodecode.options.apiKey).toBeUndefined();
    expect(out.activeProvider).toBe('claude-code');
  });

  it('preserves an existing Nodecode API key and custom provider', async () => {
    const existing = { id: 'nodecode', name: 'My Nodecode', type: 'api', apiKey: 'sk-nc-example', enabled: true };
    writeJson(providersPath, { providers: { nodecode: existing } });

    await migration.up({ rootDir });
    expect(readJson(providersPath).providers.nodecode).toEqual(existing);
  });

  it('is a no-op on re-run', async () => {
    writeJson(providersPath, { activeProvider: 'claude-code', providers: {} });

    await migration.up({ rootDir });
    const first = readFileSync(providersPath, 'utf-8');
    await migration.up({ rootDir });
    expect(readFileSync(providersPath, 'utf-8')).toBe(first);
  });
});
