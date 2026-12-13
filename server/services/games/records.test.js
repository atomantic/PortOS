import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', records: new Map(), rmError: null }));

vi.mock('fs/promises', async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    rm: vi.fn(async (...args) => {
      if (state.rmError) throw state.rmError;
      return actual.rm(...args);
    }),
  };
});

vi.mock('./store.js', () => ({
  gameRecordDir: (id) => join(state.root, id),
  isValidGameId: (id) => typeof id === 'string' && /^game-[A-Za-z0-9-]{1,80}$/.test(id),
  queueGameWrite: vi.fn(async (_id, fn) => fn()),
  readRaw: vi.fn(async (id) => state.records.get(id) ?? null),
  writeRaw: vi.fn(async (id, record) => { state.records.set(id, record); return record; }),
  deleteRaw: vi.fn(async (id) => { state.records.delete(id); }),
  listRaw: vi.fn(async () => [...state.records.values()]),
}));
vi.mock('../apps.js', () => ({ getAppById: vi.fn(async (id) => (id === 'app-1' ? { id } : null)) }));
vi.mock('../pipeline/musicLibrary.js', () => ({ isSafeMusicFilename: () => true }));
vi.mock('../sprites/records.js', () => ({ getRecord: vi.fn(async () => null) }));
vi.mock('../tracks/index.js', () => ({ getTrack: vi.fn(async () => null) }));

const { deleteGame, updateGame } = await import('./records.js');

const record = (id, name) => ({ id, appId: 'app-1', name });

describe('Game rename and delete', () => {
  beforeEach(async () => {
    state.rmError = null;
    state.root = await mkdtemp(join(tmpdir(), 'games-records-'));
    state.records = new Map([
      ['game-a', record('game-a', 'Alpha')],
      ['game-b', record('game-b', 'Beta')],
    ]);
    for (const id of ['game-a', 'game-b']) {
      await mkdir(join(state.root, id, 'manifests'), { recursive: true });
      await writeFile(join(state.root, id, 'manifests', 'game-assets-v1.json'), '{}');
    }
  });
  afterEach(() => {
    state.rmError = null;
    return rm(state.root, { recursive: true, force: true });
  });

  it('renames a Game and refuses a blank name', async () => {
    expect((await updateGame('game-a', { name: ' Renamed ' })).name).toBe('Renamed');
    await expect(updateGame('game-a', { name: '   ' })).rejects.toMatchObject({ status: 400 });
    expect(state.records.get('game-a').name).toBe('Renamed');
  });

  it('removes the record and only its own manifests', async () => {
    await expect(deleteGame('game-a')).resolves.toEqual({ id: 'game-a' });
    expect(state.records.has('game-a')).toBe(false);
    expect(await readdir(state.root)).toEqual(['game-b']);
    expect(await readdir(join(state.root, 'game-b', 'manifests'))).toEqual(['game-assets-v1.json']);
    expect(state.records.has('game-b')).toBe(true);
  });

  it('leaves unrelated files in the Game directory alone', async () => {
    await writeFile(join(state.root, 'game-a', 'keep.txt'), 'x');
    await deleteGame('game-a');
    expect(await readdir(join(state.root, 'game-a'))).toEqual(['keep.txt']);
  });

  it.each(['../game-b', 'game-a/../../x', '', 'sprite-1', undefined])(
    'refuses invalid id %j without touching disk',
    async (id) => {
      await expect(deleteGame(id)).rejects.toMatchObject({ status: 404 });
      expect(state.records.size).toBe(2);
      expect(await readdir(state.root)).toHaveLength(2);
    },
  );

  it('still succeeds when manifest cleanup fails after the record is gone', async () => {
    state.rmError = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(deleteGame('game-a')).resolves.toEqual({ id: 'game-a' });
    expect(state.records.has('game-a')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('game-a');
    expect(warn.mock.calls[0][0]).toContain('operation not permitted');
    warn.mockRestore();
  });

  it('refuses an unknown Game', async () => {
    await expect(deleteGame('game-zzz')).rejects.toMatchObject({ status: 404 });
    expect(state.records.size).toBe(2);
  });
});
