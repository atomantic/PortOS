import { describe, it, expect, vi, beforeEach } from 'vitest';

const collections = [];
const feed = vi.hoisted(() => ({ insertFinishedSketches: vi.fn(async () => []) }));
vi.mock('./creativeSketches/store.js', () => feed);
const socket = vi.hoisted(() => ({ emitToOperators: vi.fn() }));
vi.mock('./socketIo.js', () => ({ ...socket }));
vi.mock('./mediaCollections.js', () => ({
  ERR_DUPLICATE: 'DUPLICATE',
  findOrCreateAvatarCollection: vi.fn(async () => {
    const found = collections.find((entry) => entry.id === 'avatars');
    if (found) return found;
    const collection = { id: 'avatars', name: 'Avatars', items: [] };
    collections.push(collection);
    return collection;
  }),
  findOrCreateResearchCollection: vi.fn(async () => {
    const found = collections.find((entry) => entry.id === 'research');
    if (found) return found;
    const collection = { id: 'research', name: 'Research', items: [] };
    collections.push(collection);
    return collection;
  }),
  findOrCreateCollectionByName: vi.fn(async ({ name }) => {
    await new Promise((r) => setTimeout(r, 5));
    let c = collections.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!c) { c = { id: `c${collections.length}`, name, items: [] }; collections.push(c); }
    return c;
  }),
  addItem: vi.fn(async (id, item) => {
    const c = collections.find((x) => x.id === id);
    if (c.items.some((i) => i.kind === item.kind && i.ref === item.ref)) throw Object.assign(new Error('dup'), { code: 'DUPLICATE' });
    c.items.push(item);
  }),
}));

const collectionStore = await import('./mediaCollections.js');
const { mediaJobEvents } = await import('./mediaJobQueue/index.js');
const { fileIntoRequestedCollection, initRequestedCollectionHook, __testing } = await import('./requestedCollectionHook.js');

beforeEach(() => { __testing.reset(); collections.length = 0; socket.emitToOperators.mockClear(); feed.insertFinishedSketches.mockClear(); initRequestedCollectionHook(); });

describe('requested collection hook', () => {
  it('creates the named collection once and files image and video renders into it', async () => {
    mediaJobEvents.emit('completed', { kind: 'image', id: 'j1', params: { collectionName: 'Sketches' }, result: { filename: 'a.png' } });
    mediaJobEvents.emit('completed', { kind: 'video', id: 'j2', params: { collectionName: ' sketches ' }, result: { generationId: 'gen-2' } });
    mediaJobEvents.emit('completed', { kind: 'image', id: 'j1', params: { collectionName: 'Sketches' }, result: { filename: 'a.png' } });
    await __testing.drain();
    expect(collections).toHaveLength(1);
    expect(collections[0].items).toHaveLength(2);
    expect(collections[0].items).toEqual(expect.arrayContaining([
      { kind: 'image', ref: 'a.png' }, { kind: 'video', ref: 'gen-2' },
    ]));
  });

  it('files queued and synchronous avatar images into the fixed bucket, even with a same-named collection', async () => {
    collections.push({ id: 'other', name: 'Avatars', items: [] });
    mediaJobEvents.emit('completed', { kind: 'image', id: 'j5', params: { collectionName: ' Avatars ' }, result: { filename: 'edit.png' } });
    await Promise.all([__testing.drain(), fileIntoRequestedCollection('avatars', { kind: 'image', ref: 'refine.png' })]);
    expect(collections[0].items).toEqual([]);
    const avatarItems = collections.find(({ id }) => id === 'avatars').items;
    expect(avatarItems).toHaveLength(2);
    expect(avatarItems).toEqual(expect.arrayContaining([
      { kind: 'image', ref: 'edit.png' }, { kind: 'image', ref: 'refine.png' },
    ]));
    expect(socket.emitToOperators).toHaveBeenCalledWith('voice:avatar:library:changed');
  });

  it('files only finished, server-tagged Mind assets in Research and puts them in the Ideas feed', async () => {
    const emit = (status, job) => mediaJobEvents.emit(status, job);
    collections.push({ id: 'unrelated', name: 'Research', items: [] });
    const before = { kind: 'video', id: 'running', params: { mindResearch: true } };
    emit('failed', before);
    emit('completed', { ...before, id: 'no-result' });
    emit('completed', { kind: 'image', id: 'mind-image', params: { mindResearch: true, prompt: 'A kiln at dawn, seen from the river.' }, result: { filename: 'draft.png' } });
    emit('completed', { kind: 'video', id: 'mind-video', params: { mindResearch: true, collectionName: 'Ignore this' }, result: { generationId: 'draft-video' } });
    emit('completed', { kind: 'image', id: 'manual', params: { collectionName: 'Research' }, result: { filename: 'manual.png' } });
    await __testing.drain();
    expect(collections).toEqual([
      { id: 'unrelated', name: 'Research', items: [{ kind: 'image', ref: 'manual.png' }] },
      { id: 'research', name: 'Research', items: [
        { kind: 'image', ref: 'draft.png' }, { kind: 'video', ref: 'draft-video' },
      ] },
    ]);
    expect(feed.insertFinishedSketches.mock.calls.flat(2)).toEqual([
      { kind: 'image', source: 'mind', mediaKey: 'image:draft.png', title: 'A kiln at dawn, seen from the river.', request: { premise: 'A kiln at dawn, seen from the river.' } },
      { kind: 'clip', source: 'mind', mediaKey: 'video:draft-video', title: 'An idea from the Mind', request: { premise: '' } },
    ]);
  });

  it('files a creative-play render in Research and leaves its waiting idea to the sketch hook', async () => {
    mediaJobEvents.emit('completed', { kind: 'image', id: 'play', params: { mindResearch: true, prompt: 'A kiln.', creativeSketch: { sketchId: 'sketch-1' } }, result: { filename: 'play.png' } });
    await __testing.drain();
    expect(collections[0].items).toEqual([{ kind: 'image', ref: 'play.png' }]);
    expect(feed.insertFinishedSketches).not.toHaveBeenCalled();
  });

  it('still reaches the Ideas feed when filing the render in Research fails', async () => {
    collectionStore.addItem.mockRejectedValueOnce(new Error('unwritable'));
    mediaJobEvents.emit('completed', {
      id: 'image', kind: 'image', params: { mindResearch: true }, result: { filename: 'draft.png' },
    });
    await __testing.drain();
    expect(collections[0].items).toEqual([]);
    expect(feed.insertFinishedSketches).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ mediaKey: 'image:draft.png' })]);
  });

  it('keeps a persisted animated GIF as an image asset without flattening it', async () => {
    mediaJobEvents.emit('completed', {
      id: 'gif', kind: 'image', params: { mindResearch: true }, result: { filename: 'motion.gif' },
    });
    await __testing.drain();
    expect(collections[0].items).toEqual([{ kind: 'image', ref: 'motion.gif' }]);
    expect(feed.insertFinishedSketches).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ kind: 'image', mediaKey: 'image:motion.gif' })]);
  });

  it('ignores jobs without a collection name', async () => {
    mediaJobEvents.emit('completed', { kind: 'image', id: 'j3', params: {}, result: { filename: 'b.png' } });
    await __testing.drain();
    expect(collections).toHaveLength(0);
  });
});
