import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-retired-data-') }));
// Backup publication is a cross-process fence; run the work directly here.
vi.mock('../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (work) => work() }));
afterAll(cleanupTempDataRoots);

const { PATHS } = await import('../lib/fileUtils.js');
const { RETIRED_FEATURES } = await import('../lib/retiredFeatures.js');
const { listRetiredFeatureData, removeRetiredFeatureData } = await import('./retiredFeatureData.js');

const BEEPER_TABLES = RETIRED_FEATURES.find((feature) => feature.id === 'beeper').tables;

// A database that still holds two of Beeper's tables. Statements are recorded so the
// removal can be checked for its drop list and audit purge.
function fakeDb({ present = ['beeper_messages', 'tribe_identities'], rows = 3 } = {}) {
  const statements = [];
  const query = vi.fn(async (sql, params) => {
    statements.push(sql);
    if (sql.includes('to_regclass')) return { rows: params[0].map((name) => ({ name, present: present.includes(name) })) };
    if (sql.startsWith('SELECT count(*)')) return { rows: [{ count: String(rows) }] };
    if (sql.startsWith('DELETE FROM record_audit')) return { rowCount: 4 };
    return { rows: [], rowCount: 0 };
  });
  return { query, withTransaction: (fn) => fn({ query }), statements };
}

const writeData = (relative, contents = 'example') => {
  const path = join(PATHS.data, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
};

describe('retired feature data', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('reports each retired feature with what is still on disk and in the database', async () => {
    writeData('beeper/attachments/example-account/photo.jpg');
    const { features } = await listRetiredFeatureData({ db: fakeDb() });

    const beeper = features.find((feature) => feature.id === 'beeper');
    expect(beeper).toMatchObject({ present: true, label: 'Beeper', retiredIn: 'v3.0.0' });
    expect(beeper.dirs).toEqual([expect.objectContaining({ name: 'beeper', path: 'data/beeper', fileCount: 1 })]);
    expect(beeper.tables).toEqual([{ name: 'beeper_messages', rows: 3 }, { name: 'tribe_identities', rows: 3 }]);
    expect(beeper).not.toHaveProperty('dataDirs');

    const agents = features.find((feature) => feature.id === 'social-agents');
    expect(agents).toMatchObject({ present: false, dirs: [], tables: [] });
  });

  it('keeps everything until the user asks, then removes the files, tables and their audit snapshots', async () => {
    writeData('beeper/attachments/example-account/photo.jpg');
    writeData('beeper-unrelated.json', '{}');
    const db = fakeDb();

    const result = await removeRetiredFeatureData('beeper', { db });

    expect(result).toEqual({ featureId: 'beeper', dirsRemoved: 1, tablesDropped: 2, auditRowsRemoved: 4 });
    expect(existsSync(join(PATHS.data, 'beeper'))).toBe(false);
    expect(existsSync(join(PATHS.data, 'beeper-unrelated.json'))).toBe(true);
    expect(db.statements).toContain(`DROP TABLE IF EXISTS ${BEEPER_TABLES.join(', ')} RESTRICT`);
    expect(db.query).toHaveBeenCalledWith('DELETE FROM record_audit WHERE table_name = ANY($1::text[])', [BEEPER_TABLES]);
  });

  it('removes a retired file and keeps the rest of its directory', async () => {
    writeData('insights/themes.json', '{"themes":[]}');
    writeData('insights/narrative.json', '{}');
    const { features } = await listRetiredFeatureData({ db: fakeDb() });
    expect(features.find(({ id }) => id === 'taste-themes')).toMatchObject({ present: true, dirs: [{ path: 'data/insights/themes.json' }] });

    await removeRetiredFeatureData('taste-themes', { db: fakeDb() });
    expect(existsSync(join(PATHS.data, 'insights/themes.json'))).toBe(false);
    expect(existsSync(join(PATHS.data, 'insights/narrative.json'))).toBe(true);
  });

  it('removes the Quota Burn files but not the in-flight record the universe bible handlers use', async () => {
    for (const name of ['quota-burn', 'quota-burn-runs', 'quota-burn-denials', 'quota-burn-inflight', 'maintenance-runs']) writeData(`cos/${name}.json`, '{}');

    expect(await removeRetiredFeatureData('quota-burn', { db: fakeDb() })).toMatchObject({ dirsRemoved: 3, tablesDropped: 0 });
    for (const [name, kept] of [['quota-burn', false], ['quota-burn-runs', false], ['quota-burn-denials', false], ['quota-burn-inflight', true], ['maintenance-runs', true]]) {
      expect(existsSync(join(PATHS.data, `cos/${name}.json`)), name).toBe(kept);
    }
  });

  it('removes a file-only feature without touching the database', async () => {
    writeData('agents/accounts.json', '{"accounts":[]}');
    const db = fakeDb();

    expect(await removeRetiredFeatureData('social-agents', { db })).toEqual({
      featureId: 'social-agents', dirsRemoved: 1, tablesDropped: 0, auditRowsRemoved: 0,
    });
    expect(existsSync(join(PATHS.data, 'agents'))).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('lists and removes saved Weekly Digest files without touching sibling CoS data', async () => {
    writeData('cos/digests/2026-W14.json', '{"weekId":"2026-W14"}');
    writeData('cos/state.json', '{}');
    const db = fakeDb();

    const { features } = await listRetiredFeatureData({ db });
    expect(features.find(({ id }) => id === 'weekly-digest')).toMatchObject({
      present: true,
      dirs: [expect.objectContaining({ path: 'data/cos/digests', fileCount: 1 })],
    });

    expect(await removeRetiredFeatureData('weekly-digest', { db })).toEqual({
      featureId: 'weekly-digest', dirsRemoved: 1, tablesDropped: 0, auditRowsRemoved: 0,
    });
    expect(existsSync(join(PATHS.data, 'cos/digests'))).toBe(false);
    expect(existsSync(join(PATHS.data, 'cos/state.json'))).toBe(true);
  });

  it('refuses an unknown feature id', async () => {
    await expect(removeRetiredFeatureData('settings', { db: fakeDb() })).rejects.toMatchObject({ status: 404 });
  });
});
