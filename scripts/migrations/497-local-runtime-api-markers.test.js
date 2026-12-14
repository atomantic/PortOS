import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './497-local-runtime-api-markers.js';

describe('migration 497 - local-runtime API markers', () => {
  let rootDir;
  let providersPath;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'migration-497-'));
    await mkdir(join(rootDir, 'data'));
    providersPath = join(rootDir, 'data/providers.json');
  });

  afterEach(async () => rm(rootDir, { recursive: true, force: true }));

  it('marks only the lmstudio and mtplx API records, leaves every other field alone, and is idempotent', async () => {
    const doc = {
      activeProvider: 'lmstudio',
      providers: {
        lmstudio: { id: 'lmstudio', type: 'api', endpoint: 'http://localhost:1234/v1', models: ['example-model'], enabled: true },
        mtplx: { id: 'mtplx', type: 'api', endpoint: 'http://127.0.0.1:8000/v1', enabled: false },
        ollama: { id: 'ollama', type: 'api' },
      },
    };
    await writeFile(providersPath, JSON.stringify(doc));

    expect(await migration.up({ rootDir })).toEqual({ updated: 2 });
    const expected = structuredClone(doc);
    expected.providers.lmstudio.lmstudioBacked = true;
    expected.providers.mtplx.mtplxBacked = true;
    expect(JSON.parse(await readFile(providersPath, 'utf8'))).toEqual(expected);

    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(JSON.parse(await readFile(providersPath, 'utf8'))).toEqual(expected);
  });

  it('skips same-id CLI records and records that already carry the marker', async () => {
    const doc = {
      providers: {
        lmstudio: { id: 'lmstudio', type: 'cli', command: 'example' },
        mtplx: { id: 'mtplx', type: 'api', mtplxBacked: true },
      },
    };
    await writeFile(providersPath, JSON.stringify(doc));
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(JSON.parse(await readFile(providersPath, 'utf8'))).toEqual(doc);
  });

  it('is a no-op without a providers file', async () => {
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
  });
});
