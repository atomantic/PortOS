import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const io = vi.hoisted(() => ({ root: '', reads: 0, statError: null, onRead: null }));
vi.mock('node:fs/promises', async original => {
  const real = await original();
  return { ...real, stat: async (...args) => {
    if (io.statError) throw io.statError;
    return real.stat(...args);
  } };
});
vi.mock('../../lib/fileUtils.js', async () => {
  const { readJSONFile } = await import('../../lib/jsonIo.js');
  const { atomicWrite } = await import('../../lib/fileCore.js');
  return {
    PATHS: { data: io.root }, atomicWrite,
    readJSONFile: async (...args) => {
      const read = ++io.reads;
      const value = await readJSONFile(...args);
      await io.onRead?.(read);
      return value;
    },
  };
});

let history;
let file;
beforeAll(async () => {
  io.root = await mkdtemp(join(tmpdir(), 'video-history-'));
  file = join(io.root, 'video-history.json');
  history = await import('./history.js');
});
beforeEach(async () => {
  io.reads = 0;
  io.statError = null;
  io.onRead = null;
  await rm(file, { force: true });
});
afterAll(async () => { await rm(io.root, { recursive: true, force: true }); });

// Keep these tests local to their fixture, without instance identity or peer announcements.
const mutateVideoHistory = mutator => history.mutateVideoHistory(mutator, { stampOrigin: false });

describe('mutateVideoHistory serialization', () => {
  it('does not lose an entry when two mutations run concurrently', async () => {
    // Without the write tail, both reads see the empty array and the later save
    // clobbers the earlier entry — the store would end with one item, not two.
    await Promise.all([
      mutateVideoHistory((h) => { h.unshift({ id: 'a' }); return h; }),
      mutateVideoHistory((h) => { h.unshift({ id: 'b' }); return h; }),
    ]);
    expect((await history.loadHistory()).map((x) => x.id).sort()).toEqual(['a', 'b']);
  });

  it('applies mutations in call order (later mutation sees earlier writes)', async () => {
    await mutateVideoHistory((h) => { h.unshift({ id: '1' }); return h; });
    const result = await mutateVideoHistory((h) => { h.unshift({ id: '2' }); return h; });
    expect(result.map((x) => x.id)).toEqual(['2', '1']);
  });

  it('a rejecting mutation does not wedge subsequent writes', async () => {
    await expect(mutateVideoHistory(() => { throw new Error('boom'); })).rejects.toThrow('boom');
    await mutateVideoHistory((h) => { h.unshift({ id: 'after' }); return h; });
    expect((await history.loadHistory()).map((x) => x.id)).toEqual(['after']);
  });
});

describe('setHistoryItemHidden', () => {
  it('saves Hide and Show for one video, and answers 404 for an unknown id', async () => {
    const { setHistoryItemHidden } = await import('./historyOps.js');
    const hiddenRows = async () => (await history.loadHistory()).filter((row) => row.hidden).map(({ id }) => id);
    await history.saveHistory([{ id: 'a' }, { id: 'b' }]);
    await setHistoryItemHidden('a', true);
    expect(await hiddenRows()).toEqual(['a']);
    await setHistoryItemHidden('a', false);
    expect(await hiddenRows()).toEqual([]);
    await expect(setHistoryItemHidden('missing', true)).rejects.toMatchObject({ status: 404 });
  });
});

describe('getHistoryItem', () => {
  const getHistoryItem = id => history.getHistoryItem(id);

  it('resolves an id whose filename is unrelated to it (the timeline case)', async () => {
    await history.saveHistory([
      { id: 'final-1', filename: 'timeline-abcd1234-1700000000000.mp4' },
      { id: 'scene-1', filename: 'scene-1.mp4' },
    ]);
    expect(await getHistoryItem('final-1')).toEqual({
      id: 'final-1',
      filename: 'timeline-abcd1234-1700000000000.mp4',
    });
  });

  it('returns null — not a throw — for an id absent from history', async () => {
    await history.saveHistory([{ id: 'scene-1', filename: 'scene-1.mp4' }]);
    expect(await getHistoryItem('gone-1')).toBeNull();
  });

  it('returns null on an empty history rather than undefined', async () => {
    expect(await getHistoryItem('anything')).toBeNull();
  });

  it('matches ids exactly — a filename stem is not an id', async () => {
    await history.saveHistory([{ id: 'final-1', filename: 'timeline-final-1.mp4' }]);
    expect(await getHistoryItem('timeline-final-1')).toBeNull();
  });

  it('survives a malformed entry sitting in the list', async () => {
    // A hand-edited or half-written history file must not make the lookup
    // throw on the null row before it reaches the entry the caller asked for.
    await history.saveHistory([null, { filename: 'no-id.mp4' }, { id: 'scene-1', filename: 'scene-1.mp4' }]);
    const entry = await getHistoryItem('scene-1');
    expect(entry?.filename).toBe('scene-1.mp4');
  });

  it('shares one read between concurrent lookups, list readers and card readers', async () => {
    const row = { id: 'clip', prompt: 'first', settings: { inputs: ['original'] } };
    await history.saveHistory([row, { ...row, prompt: 'duplicate' }]);
    const [full, compact, ...hits] = await Promise.all([
      history.readHistorySnapshot(), history.loadCompactHistory(),
      ...Array.from({ length: 40 }, () => getHistoryItem(row.id)),
    ]);
    expect(hits.every(hit => hit === full[0])).toBe(true);
    expect(await getHistoryItem(row.id)).toEqual(row);
    expect(compact[0]._promptPreviewSource).toBe('first');
    expect(Object.isFrozen(full)).toBe(true);
    expect(Object.isFrozen(full[0].settings)).toBe(true);
    expect(() => hits[0].settings.inputs.push('changed')).toThrow();
    expect(io.reads).toBe(1);
  });

  it('refreshes across saves, mutations and an external file replacement', async () => {
    await history.saveHistory([{ id: 'clip', prompt: 'initial' }]);
    expect((await getHistoryItem('clip')).prompt).toBe('initial');
    await history.saveHistory([{ id: 'clip', prompt: 'saved' }]);
    expect((await getHistoryItem('clip')).prompt).toBe('saved');
    await mutateVideoHistory(rows => {
      rows[0].prompt = 'mutated';
      return rows;
    });
    expect((await getHistoryItem('clip')).prompt).toBe('mutated');
    const replacement = file + '.restore';
    await writeFile(replacement, JSON.stringify([{ id: 'clip', prompt: 'externally replaced' }]));
    await rename(replacement, file);
    expect((await getHistoryItem('clip')).prompt).toBe('externally replaced');
  });

  it('does not expose an in-place edit made by a failed mutator', async () => {
    const row = { id: 'clip', settings: { inputs: ['original'] } };
    await history.saveHistory([row]);
    const cached = await getHistoryItem(row.id);
    await expect(mutateVideoHistory(rows => {
      rows[0].settings.inputs.push('changed');
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await getHistoryItem(row.id)).toBe(cached);
    expect(cached).toEqual(row);
    expect(await history.loadHistory()).toEqual([row]);
  });

  it('rejects unreadable or corrupt history even after a successful lookup', async () => {
    await history.saveHistory([{ id: 'clip' }]);
    expect(await getHistoryItem('clip')).toEqual({ id: 'clip' });
    io.statError = Object.assign(new Error('unreadable'), { code: 'EACCES' });
    await expect(getHistoryItem('clip')).rejects.toThrow('unreadable');
    io.statError = null;
    await writeFile(file, '{invalid');
    await expect(getHistoryItem('clip')).rejects.toThrow();
  });
});

describe('readHistoryById', () => {
  it('returns a defensive per-request Map so caller mutations cannot poison later lookups', async () => {
    await history.saveHistory([
      { id: 'original', filename: 'real.mp4' },
      { id: 'original', filename: 'duplicate.mp4' },
    ]);
    const byId = await history.readHistoryById();
    expect(byId).toBeInstanceOf(Map);
    expect(byId.get('original')).toEqual({ id: 'original', filename: 'real.mp4' });
    expect(Object.isFrozen(byId.get('original'))).toBe(true);

    byId.set('original', { id: 'original', filename: 'wrong.mp4' });
    byId.set('injected', { id: 'injected', filename: 'evil.mp4' });
    expect(await history.getHistoryItem('original')).toEqual({ id: 'original', filename: 'real.mp4' });
    expect(await history.getHistoryItem('injected')).toBeNull();

    byId.delete('original');
    byId.clear();
    expect(await history.getHistoryItem('original')).toEqual({ id: 'original', filename: 'real.mp4' });
    const nextById = await history.readHistoryById();
    expect(nextById).not.toBe(byId);
    expect(nextById.get('original')).toEqual({ id: 'original', filename: 'real.mp4' });
    expect(nextById.has('injected')).toBe(false);
    expect(io.reads).toBe(1);
  });
});

describe('reads during continuous saves (#27356)', () => {
  const ids = rows => rows.map(row => row.id);
  // Every read is overtaken by a save, so no attempt sees a stable revision.
  const saveDuringRead = read => history.saveHistory([{ id: 'clip' }, { id: `save-${read}` }]);

  it('answers with a complete uncached list instead of throwing', async () => {
    await history.saveHistory([{ id: 'clip' }]);
    io.onRead = saveDuringRead;
    const rows = await history.readHistorySnapshot();
    expect(ids(rows)).toEqual(['clip', 'save-3']);
    expect(Object.isFrozen(rows[0])).toBe(true);
    io.onRead = null;
    const newest = await history.readHistorySnapshot();
    expect(ids(newest)).toEqual(['clip', 'save-4']);
    expect(await history.readHistorySnapshot()).toBe(newest);
  });

  it('lets a reader that starts after its own save see it, without joining the plain read', async () => {
    await history.saveHistory([{ id: 'clip' }]);
    const plain = Promise.withResolvers();
    const own = Promise.withResolvers();
    const plainStarted = Promise.withResolvers();
    const ownStarted = Promise.withResolvers();
    io.onRead = async read => {
      if (read < 4) return saveDuringRead(read);
      (read === 4 ? plainStarted : ownStarted).resolve();
      await (read === 4 ? plain : own).promise;
    };
    const first = history.readHistorySnapshot();
    await plainStarted.promise;
    await history.saveHistory([{ id: 'mine' }]);
    const second = history.readHistorySnapshot();
    await ownStarted.promise;
    plain.resolve();
    await first;
    // The finished plain read must not release the newer reader's shared slot.
    const third = history.readHistorySnapshot();
    own.resolve();
    expect(ids(await second)).toEqual(['mine']);
    expect(await third).toBe(await second);
    expect(io.reads).toBe(5);
  });

  it('still throws when the plain read finds an invalid file', async () => {
    await history.saveHistory([{ id: 'clip' }]);
    io.onRead = read => history.saveHistory(read < 3 ? [{ id: 'clip' }] : { not: 'a list' });
    await expect(history.readHistorySnapshot()).rejects.toThrow('Unreadable JSON file');
    expect(io.reads).toBe(4);
  });
});
