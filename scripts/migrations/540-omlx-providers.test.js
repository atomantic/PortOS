import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import migration from './540-omlx-providers.js';

it('adds the missing oMLX presets exactly like a fresh install and keeps a customized one', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'portos-omlx-providers-'));
  try {
    const path = join(rootDir, 'data', 'providers.json');
    const { providers: seed } = JSON.parse(await readFile(new URL('../../data.reference/providers.json', import.meta.url), 'utf8'));
    const custom = { id: 'omlx', name: 'My oMLX', enabled: true };
    await mkdir(join(rootDir, 'data'));
    await writeFile(path, JSON.stringify({ activeProvider: 'ollama', providers: { omlx: custom } }));

    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, added: 2 });
    const data = JSON.parse(await readFile(path, 'utf8'));
    expect(data).toEqual({
      activeProvider: 'ollama',
      providers: { omlx: custom, 'opencode-omlx': seed['opencode-omlx'], 'opencode-omlx-tui': seed['opencode-omlx-tui'] },
    });
    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, reason: 'already-present', added: 0 });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
