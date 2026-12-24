import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './480-assign-memory-classifier-lmstudio.js';

describe('migration 480 — assign the memory classifier to LM Studio', () => {
  let rootDir;
  const file = (name) => join(rootDir, 'data', name);
  const write = (name, value) => writeFileSync(file(name), JSON.stringify(value));
  const settings = () => JSON.parse(readFileSync(file('settings.json'), 'utf8'));
  const withLmStudio = (extra = {}) => write('providers.json', { providers: { lmstudio: { id: 'lmstudio', type: 'api', enabled: true, endpoint: 'http://localhost:1234/v1', ...extra } } });

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-480-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.stubEnv('LM_STUDIO_URL', '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('assigns an unassigned install to its LM Studio provider with the default legacy model', async () => {
    write('settings.json', { theme: 'dark' });
    withLmStudio();
    await expect(migration.up({ rootDir })).resolves.toEqual({ assigned: true });
    expect(settings()).toEqual({ theme: 'dark', memoryClassifier: { providerId: 'lmstudio', model: 'gptoss-20b' } });
  });

  it('carries the model from the legacy config and leaves that file untouched', async () => {
    write('settings.json', {});
    withLmStudio();
    const legacy = { model: 'example-model', fallbackToPatterns: false };
    write('memory-classifier-config.json', legacy);
    await migration.up({ rootDir });
    expect(settings().memoryClassifier).toEqual({ providerId: 'lmstudio', model: 'example-model' });
    expect(JSON.parse(readFileSync(file('memory-classifier-config.json'), 'utf8'))).toEqual(legacy);
  });

  it('creates settings.json when it is absent', async () => {
    withLmStudio();
    await migration.up({ rootDir });
    expect(settings().memoryClassifier.providerId).toBe('lmstudio');
  });

  it('leaves an existing assignment untouched, including an explicit none', async () => {
    withLmStudio();
    for (const memoryClassifier of [{ providerId: 'ollama', model: 'm' }, { providerId: 'none' }]) {
      write('settings.json', { memoryClassifier });
      await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false });
      expect(settings().memoryClassifier).toEqual(memoryClassifier);
    }
  });

  it('stays unassigned without an enabled LM Studio provider', async () => {
    write('settings.json', {});
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false });
    write('providers.json', { providers: { ollama: { id: 'ollama', enabled: true } } });
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false });
    withLmStudio({ enabled: false });
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false });
    expect(settings()).toEqual({});
  });

  it('leaves the classifier unassigned when the provider targets a different instance than the legacy path', async () => {
    write('settings.json', {});
    withLmStudio({ endpoint: 'http://192.0.2.20:1234/v1' });
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false, reason: 'endpoint-mismatch' });
    write('memory-classifier-config.json', { endpoint: 'http://192.0.2.20:1234/v1/chat/completions' });
    await expect(migration.up({ rootDir })).resolves.toEqual({ assigned: true });
  });

  it('does not treat a different proxy path or loopback family as the same instance', async () => {
    write('settings.json', {});
    write('memory-classifier-config.json', { endpoint: 'http://proxy.example.com/tenant-a/v1/chat/completions' });
    withLmStudio({ endpoint: 'http://proxy.example.com/tenant-b/v1' });
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ reason: 'endpoint-mismatch' });
    write('memory-classifier-config.json', { endpoint: 'http://127.0.0.1:1234/v1/chat/completions' });
    withLmStudio({ endpoint: 'http://[::1]:1234/v1' });
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ reason: 'endpoint-mismatch' });
    write('memory-classifier-config.json', { endpoint: 'http://proxy.example.com/tenant-a/v1/chat/completions' });
    withLmStudio({ endpoint: 'http://proxy.example.com/tenant-a/v1/' });
    await expect(migration.up({ rootDir })).resolves.toEqual({ assigned: true });
  });

  it('honors LM_STUDIO_URL as the legacy target', async () => {
    write('settings.json', {});
    withLmStudio({ endpoint: 'http://192.0.2.30:1234/v1' });
    vi.stubEnv('LM_STUDIO_URL', 'http://192.0.2.30:1234/v1/');
    await expect(migration.up({ rootDir })).resolves.toEqual({ assigned: true });
  });

  it('respects a legacy config that disabled classification', async () => {
    write('settings.json', {});
    withLmStudio();
    write('memory-classifier-config.json', { enabled: false });
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false });
    expect(settings()).toEqual({});
  });

  it('does nothing on an install with no data files', async () => {
    await expect(migration.up({ rootDir })).resolves.toMatchObject({ assigned: false });
    expect(existsSync(file('settings.json'))).toBe(false);
  });
});
