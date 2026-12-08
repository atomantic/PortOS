import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findImportedNamesake, foldEidoverseName, typedNameAccount } from './eidoverseImportedOwner.js';

const importedId = 'u-aaaaaaaaaaaaaaaaaaaa';
const otherId = 'u-bbbbbbbbbbbbbbbbbbbb';
const freshId = 'u-cccccccccccccccccccc';
let root;

const writeDirectory = (ids, file = '.directory.json') => writeFile(join(root, file), JSON.stringify({ v: 2, ids }), { mode: 0o600 });
const entry = (name, kind, subs = [], extra = {}) => ({ name, subs, kind, since: 1, ...extra });

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'portos-eidoverse-directory-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('imported owner lookup', () => {
  it('finds an account-less imported identity whose folded name matches the human', async () => {
    await writeDirectory({
      [importedId]: entry('Éxample Human', 'imported'),
      [otherId]: entry('Example Elder', 'imported'),
      [freshId]: entry('Example Human', 'account', ['human:example:1']),
    });
    expect(await findImportedNamesake(root, 'garden', 'example-human'))
      .toEqual({ worn: false, wornId: null, candidates: [{ id: importedId, name: 'Éxample Human' }] });
  });

  it('reports a typed-name account that already wears an identity', async () => {
    await writeDirectory({
      [importedId]: entry('Example Human', 'imported'),
      [freshId]: entry('Example Human', 'account', [typedNameAccount(' Example Human ')]),
    });
    const found = await findImportedNamesake(root, 'garden', 'Example Human');
    expect(found).toEqual({ worn: true, wornId: freshId, candidates: [{ id: importedId, name: 'Example Human' }] });
    expect(JSON.stringify(found)).not.toContain('local:');
  });

  it('ignores a world-scoped wearer and other worlds, and reads the pre-rename file', async () => {
    await writeDirectory({
      [importedId]: entry('Example Human', 'imported', [], { world: 'garden' }),
      [otherId]: entry('Example Human', 'imported', [], { world: 'orchard' }),
      [freshId]: entry('Example Human', 'account', ['local:example human'], { world: 'garden' }),
    }, '.v4-directory.json');
    expect(await findImportedNamesake(root, 'garden', 'Example Human'))
      .toEqual({ worn: false, wornId: null, candidates: [{ id: importedId, name: 'Example Human' }] });
  });

  it('treats a missing directory as nobody imported, and refuses one it cannot parse without quoting it', async () => {
    expect(await findImportedNamesake(root, 'garden', 'Example Human')).toEqual({ worn: false, wornId: null, candidates: [] });
    await writeFile(join(root, '.directory.json'), '{"ids": {"u-x": {"subs": ["human:example:secret"]');
    await expect(findImportedNamesake(root, 'garden', 'Example Human'))
      .rejects.toThrow(/^The Eidoverse identity directory has an unknown shape$/);
  });

  it('folds like the runtime and shapes the typed account like its door', () => {
    expect(foldEidoverseName('Mari\u200Bgöld_ Ex.')).toBe('marigoldex');
    expect(typedNameAccount('  Ann <B> ')).toBe('local:ann \u2039b\u203A');
  });
});
