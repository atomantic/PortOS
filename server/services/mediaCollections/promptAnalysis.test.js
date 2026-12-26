import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCollection: vi.fn(), resolveMediaLocations: vi.fn(),
  readImageSidecar: vi.fn(), updateImagePrompt: vi.fn(), assertGalleryFilename: vi.fn(),
  getHistoryItem: vi.fn(), loadHistory: vi.fn(), updateHistoryItemPrompt: vi.fn(),
  promptFromMedia: vi.fn(), emitToOperators: vi.fn(),
}));
vi.mock('./collectionStore.js', () => ({ getCollection: mocks.getCollection, itemKey: item => `${item.kind}:${item.ref}` }));
vi.mock('../peer/peerHostedMedia.js', () => ({ resolveMediaLocations: mocks.resolveMediaLocations }));
vi.mock('../imageGen/localGallery.js', () => ({
  readImageSidecar: mocks.readImageSidecar, updateImagePrompt: mocks.updateImagePrompt, assertGalleryFilename: mocks.assertGalleryFilename,
}));
vi.mock('../videoGen/history.js', () => ({ getHistoryItem: mocks.getHistoryItem, loadHistory: mocks.loadHistory }));
vi.mock('../videoGen/historyOps.js', () => ({ updateHistoryItemPrompt: mocks.updateHistoryItemPrompt }));
vi.mock('../mediaPromptFromMedia.js', () => ({ promptFromMedia: mocks.promptFromMedia }));
vi.mock('../socketIo.js', () => ({ emitToOperators: mocks.emitToOperators }));

import { getCollectionPromptAnalysis, startCollectionPromptAnalysis, cancelCollectionPromptAnalysis } from './promptAnalysis.js';

const image = ref => ({ kind: 'image', ref });
const video = ref => ({ kind: 'video', ref });
const selection = { providerId: 'local-vision', model: 'vision', effort: 'low' };
const statuses = id => getCollectionPromptAnalysis(id);
const finish = id => vi.waitFor(() => expect(statuses(id).status).not.toBe('running'));
let images, videos, collections;

beforeEach(() => {
  vi.resetAllMocks();
  images = new Map();
  videos = new Map();
  collections = new Map();
  mocks.getCollection.mockImplementation(async id => ({ id, items: collections.get(id) || [] }));
  mocks.resolveMediaLocations.mockImplementation(async items => items.map(item => ({ location: item.ref === 'remote.png' ? 'remote' : 'local' })));
  mocks.readImageSidecar.mockImplementation(async filename => ({ metadata: images.get(filename) || {} }));
  mocks.loadHistory.mockImplementation(async () => [...videos.values()]);
  mocks.getHistoryItem.mockImplementation(async id => videos.get(id));
  mocks.updateImagePrompt.mockImplementation(async (filename, prompt) => { images.set(filename, { prompt }); return { filename, prompt }; });
  mocks.updateHistoryItemPrompt.mockImplementation(async (id, prompt) => { videos.get(id).prompt = prompt; return { id, prompt }; });
  mocks.promptFromMedia.mockResolvedValue({ imagePrompt: 'An image', videoPrompt: 'A video' });
});
describe('collection prompt analysis', () => {
  it('processes all missing local members serially, keeps existing prompts and reports unlocalised media', async () => {
    collections.set('one', [image('existing.png'), image('missing.png'), video('video-id'), image('remote.png')]);
    images.set('existing.png', { prompt: 'Existing' });
    images.set('missing.png', { prompt: '(no prompt)' });
    videos.set('video-id', { id: 'video-id', filename: 'clip.mp4' });
    let release;
    mocks.promptFromMedia.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    expect(startCollectionPromptAnalysis('one', selection)).toMatchObject({ status: 'running' });
    startCollectionPromptAnalysis('one', selection);
    await vi.waitFor(() => expect(mocks.promptFromMedia).toHaveBeenCalledTimes(1));
    expect(mocks.promptFromMedia).toHaveBeenCalledWith({ ...selection, sourceKind: 'image', filename: 'missing.png', targets: ['image'] });
    release({ imagePrompt: 'A new description' });
    await finish('one');
    expect(mocks.promptFromMedia).toHaveBeenCalledTimes(2);
    expect(mocks.promptFromMedia).toHaveBeenLastCalledWith({ ...selection, sourceKind: 'video', videoId: 'video-id', targets: ['video'] });
    expect(mocks.updateImagePrompt).toHaveBeenCalledExactlyOnceWith('missing.png', 'A new description', { onlyIfMissing: true });
    expect(mocks.updateHistoryItemPrompt).toHaveBeenCalledExactlyOnceWith('video-id', 'A video', { onlyIfMissing: true, expectedFilename: 'clip.mp4' });
    expect(statuses('one')).toMatchObject({ status: 'done', saved: 2, existing: 1, unavailable: 1, failures: 0 });
    startCollectionPromptAnalysis('one', selection);
    await finish('one');
    expect(mocks.promptFromMedia).toHaveBeenCalledTimes(2);
  });
  it('continues after one refusal, retains successful results, and retries only the missing item', async () => {
    collections.set('two', [image('a.png'), image('b.png')]);
    mocks.promptFromMedia.mockRejectedValueOnce(Object.assign(new Error('Declined'), { code: 'PROMPT_FROM_MEDIA_DECLINED' }));
    startCollectionPromptAnalysis('two', selection);
    await finish('two');
    expect(statuses('two')).toMatchObject({ saved: 1, failures: 1 });
    startCollectionPromptAnalysis('two', selection);
    await finish('two');
    expect(statuses('two')).toMatchObject({ saved: 1, existing: 1, failures: 0 });
    expect(mocks.promptFromMedia).toHaveBeenCalledTimes(3);
  });
  it('stops after the current item and avoids launching overlapping collection jobs', async () => {
    collections.set('three', [image('a.png'), image('b.png')]);
    collections.set('four', [image('a.png'), image('b.png')]);
    let release;
    mocks.promptFromMedia.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    startCollectionPromptAnalysis('three', selection);
    startCollectionPromptAnalysis('four', selection);
    await vi.waitFor(() => expect(mocks.promptFromMedia).toHaveBeenCalledTimes(1));
    expect(statuses('four').phase).toBe('queued');
    cancelCollectionPromptAnalysis('three');
    release({ imagePrompt: 'Saved' });
    await finish('three');
    await finish('four');
    expect(statuses('three')).toMatchObject({ status: 'cancelled', saved: 1 });
    expect(statuses('four')).toMatchObject({ status: 'done', existing: 1, saved: 1 });
    expect(mocks.promptFromMedia).toHaveBeenCalledTimes(2);
  });
  it('stops on a provider mismatch instead of failing every media item', async () => {
    collections.set('five', [image('a.png'), image('b.png')]);
    mocks.promptFromMedia.mockRejectedValueOnce(Object.assign(new Error('Different model loaded'), { code: 'SPLASH_MODEL_MISMATCH' }));
    startCollectionPromptAnalysis('five', selection);
    await finish('five');
    expect(statuses('five')).toMatchObject({ status: 'failed', error: 'Different model loaded', saved: 0 });
    expect(mocks.promptFromMedia).toHaveBeenCalledTimes(1);
  });
  it('does not save a member removed during analysis or overwrite a concurrent manual edit', async () => {
    collections.set('six', [image('a.png'), image('b.png')]);
    mocks.promptFromMedia.mockImplementationOnce(async () => { collections.set('six', [image('b.png')]); return { imagePrompt: 'Ignore' }; });
    mocks.updateImagePrompt.mockImplementationOnce(async filename => { images.set(filename, { prompt: 'Manual prompt' }); return null; });
    startCollectionPromptAnalysis('six', selection);
    await finish('six');
    expect(mocks.updateImagePrompt).toHaveBeenCalledExactlyOnceWith('b.png', 'An image', { onlyIfMissing: true });
    expect(images.get('b.png').prompt).toBe('Manual prompt');
    expect(statuses('six')).toMatchObject({ status: 'done', skipped: 2, saved: 0 });
  });
});
