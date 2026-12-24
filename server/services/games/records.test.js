import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', records: new Map(), rmError: null }));

vi.mock('node:fs/promises', async (importActual) => {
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
  notifyGameChanged: vi.fn(),
  readRaw: vi.fn(async (id) => state.records.get(id) ?? null),
  writeRaw: vi.fn(async (id, record) => { state.records.set(id, record); return record; }),
  deleteRaw: vi.fn(async (id) => { state.records.delete(id); }),
  listRaw: vi.fn(async () => [...state.records.values()]),
}));
vi.mock('../apps.js', () => ({ getAppById: vi.fn(async (id) => (id === 'app-1' ? { id } : null)) }));
vi.mock('../pipeline/musicLibrary.js', () => ({ isSafeMusicFilename: () => true }));
vi.mock('../sprites/records.js', () => ({ getRecord: vi.fn(async () => null) }));
vi.mock('../tracks/index.js', () => ({ getTrack: vi.fn(async () => null) }));

const { createGame, deleteGame, updateGame, bindSprite, unbindSprite } = await import('./records.js');
const { notifyGameChanged } = await import('./store.js');

const record = (id, name) => ({ id, appId: 'app-1', name });

describe('Game rename and delete', () => {
  beforeEach(async () => {
    state.rmError = null;
    notifyGameChanged.mockClear();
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
    expect(notifyGameChanged).not.toHaveBeenCalled();
  });

  it('announces each committed write once with its id and change kind', async () => {
    const created = await createGame({ appId: 'app-1', name: 'Fresh' });
    await updateGame('game-a', { name: 'Renamed' });
    await deleteGame('game-b');
    expect(notifyGameChanged.mock.calls).toEqual([
      [created.id, 'created'],
      ['game-a', 'updated'],
      ['game-b', 'deleted'],
    ]);
  });

  it('announces binding edits as updates of the owning Game, and a refused bind not at all', async () => {
    const { getRecord } = await import('../sprites/records.js');
    getRecord.mockResolvedValue({ id: 'hero', name: 'Hero', kind: 'character', status: 'ready' });
    await bindSprite('game-a', { spriteId: 'hero' });
    await expect(bindSprite('game-a', { spriteId: 'hero' })).rejects.toMatchObject({ status: 409 });
    await unbindSprite('game-a', 'hero');
    await expect(unbindSprite('game-a', 'hero')).rejects.toMatchObject({ status: 404 });
    getRecord.mockResolvedValue(null);
    expect(notifyGameChanged.mock.calls).toEqual([['game-a', 'updated'], ['game-a', 'updated']]);
  });

  it('announces nothing for a refused or failed write', async () => {
    await expect(updateGame('game-a', { name: '   ' })).rejects.toMatchObject({ status: 400 });
    await expect(updateGame('game-zzz', { name: 'X' })).rejects.toMatchObject({ status: 404 });
    await expect(createGame({ appId: 'missing-app', name: 'X' })).rejects.toBeTruthy();
    expect(notifyGameChanged).not.toHaveBeenCalled();
  });
});
