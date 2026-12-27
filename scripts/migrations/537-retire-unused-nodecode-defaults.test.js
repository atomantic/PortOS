import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './537-retire-unused-nodecode-defaults.js';

const ORIGINAL = JSON.parse(readFileSync(new URL('./__fixtures__/489-nodecode-providers.json', import.meta.url), 'utf-8'));
let rootDir;
const save = (config) => writeFileSync(join(rootDir, 'data/providers.json'), JSON.stringify(config));
const read = () => JSON.parse(readFileSync(join(rootDir, 'data/providers.json'), 'utf-8'));
const fixture = () => ({ activeProvider: 'local', providers: { ...structuredClone(ORIGINAL), local: { id: 'local' } } });

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'nodecode-retirement-'));
  mkdirSync(join(rootDir, 'data'));
  vi.stubEnv('NODECODE_API_KEY', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(rootDir, { recursive: true, force: true });
});

describe('deprecate unused Nodecode defaults', () => {
  it('removes only the complete original group and is idempotent', async () => {
    const doc = fixture();
    doc.providers.nodecode.fallbackProvider = null;
    save(doc);
    expect(await migration.up({ rootDir })).toEqual({ ok: true, removed: 3 });
    expect(read()).toEqual({ activeProvider: 'local', providers: { local: { id: 'local' } } });
    expect(await migration.up({ rootDir })).toEqual({ ok: true, removed: 0 });
  });

  it('recognizes the unchanged group after graph-derived normalization', async () => {
    const doc = fixture();
    Object.assign(doc.providers.nodecode, { harnessId: 'direct', method: 'api', serviceId: 'nodecode', command: null });
    for (const id of ['opencode-nodecode', 'opencode-nodecode-tui']) {
      const row = doc.providers[id];
      Object.assign(row, { harnessId: 'opencode', method: row.type, serviceId: 'nodecode', apiKey: '' });
      delete row.secretEnvVars;
    }
    save(doc);
    expect(await migration.up({ rootDir })).toEqual({ ok: true, removed: 3 });
  });

  it.each([
    (doc) => { doc.providers.nodecode.apiKey = 'example'; },
    (doc) => { doc.providers['opencode-nodecode'].enabled = true; },
    (doc) => { doc.providers['opencode-nodecode-tui'].name = 'My preset'; },
    (doc) => { doc.activeProvider = 'nodecode'; },
    (doc) => { doc.providers.local.fallbackProvider = 'opencode-nodecode'; },
    (doc) => { doc.providers['nodecode'].serviceId = 'my-nodecode'; },
    (doc) => { delete doc.providers['opencode-nodecode-tui']; },
  ])('preserves an entire configured or partial group', async (change) => {
    const doc = fixture();
    change(doc);
    save(doc);
    expect(await migration.up({ rootDir })).toEqual({ ok: true, removed: 0 });
    expect(read()).toEqual(doc);
  });

  it('preserves references in settings and environment credentials', async () => {
    save(fixture());
    writeFileSync(join(rootDir, 'data/settings.json'), JSON.stringify({ providerFallbackChain: [{ providerId: 'nodecode' }] }));
    expect(await migration.up({ rootDir })).toEqual({ ok: true, removed: 0 });
    rmSync(join(rootDir, 'data/settings.json'));
    writeFileSync(join(rootDir, '.env'), 'NODECODE_API_KEY=example\n');
    expect(await migration.up({ rootDir })).toEqual({ ok: true, removed: 0 });
    expect(read()).toEqual(fixture());
  });
});
