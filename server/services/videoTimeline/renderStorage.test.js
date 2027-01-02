// Unit, parity, and non-quadratic lookup regression tests for timeline render storage.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { sha256Text } from '../../lib/fileCore.js';
import { ServerError } from '../../lib/errorHandler.js';

const isolated = { dataRoot: () => lazyTempDataRoot('render-storage-') };
vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../lib/fileUtils.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());

const state = vi.hoisted(() => ({
  history: [],
  collections: [],
  reviews: [],
  jobs: { running: [], queued: [] },
  usage: { index: {}, unreadFilmTitles: [], unreadableTitles: [] },
  fileBackend: false,
  activeReviewIds: new Set(),
  deletableErrorByKey: new Map(),
  deleteHistoryItem: vi.fn(),
  bulkUpdateCollectionItems: vi.fn(async () => ({})),
}));

vi.mock('../videoGen/history.js', () => ({ readHistorySnapshot: async () => state.history }));
vi.mock('../mediaCollections.js', () => ({
  listCollections: async () => state.collections,
  bulkUpdateCollectionItems: (...args) => state.bulkUpdateCollectionItems(...args),
}));
vi.mock('../exportReview/exportReviewStore.js', () => ({ listExportReviews: async () => state.reviews }));
vi.mock('../exportReview/exportReviewActivity.js', () => ({
  isExportReviewActive: id => state.activeReviewIds.has(id),
  withExportReviewRetirement: async (_id, fn) => fn(),
}));
vi.mock('../mediaJobQueue/state.js', () => ({
  listJobs: ({ status } = {}) => state.jobs[status] ?? [],
}));
vi.mock('../../lib/pgFileFacade.js', async original => ({ ...await original(), isFileBackend: () => state.fileBackend }));
vi.mock('../mediaUsage.js', () => ({
  readUsage: async () => state.usage,
  assertMediaKeysDeletable: async keys => {
    for (const key of keys) {
      const err = state.deletableErrorByKey.get(key);
      if (err) throw err;
    }
  },
}));
vi.mock('../videoGen/historyOps.js', () => ({
  deleteHistoryItem: (...args) => state.deleteHistoryItem(...args),
}));
vi.mock('../mediaPublish/releaseWrite.js', () => ({
  withReleaseWrite: async (_id, fn) => fn(),
}));

const { PATHS } = await import('../../lib/paths.js');
const { earlierExports, renderInventory, retireRenders } = await import('./renderStorage.js');

const PROJECT_ID = 'proj1234-aaaa-bbbb-cccc-000000000001';
const PREFIX = `timeline-${PROJECT_ID.slice(0, 8)}-`;

function makeProject(overrides = {}) {
  return {
    id: PROJECT_ID,
    name: 'Test Project',
    updatedAt: '2026-06-01T00:00:00.000Z',
    keptRenders: [],
    ...overrides,
  };
}

function makeExport(id, overrides = {}) {
  return {
    id,
    timelineProjectId: PROJECT_ID,
    modelId: 'timeline',
    originInstanceId: 'test-instance',
    filename: `${PREFIX}${id}.mp4`,
    thumbnail: `${id}.jpg`,
    createdAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  };
}

async function createVideoFile(filename, bytes = 'mp4-data') {
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(join(PATHS.videos, filename), bytes);
}

// Reference baseline classifier matching the pre-index nested-scan semantics.
function baselineClassify(project, history, collections, reviews, jobs, { incomplete, deletableErrorByKey }) {
  const sameFile = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
  const baselineShared = entry => history.some(other => other !== entry && (
    other.id === entry.id
    || sameFile(other.filename, entry.filename)
    || sameFile(other.thumbnail, entry.thumbnail)
    || other.upscaledFrom === entry.id
    || other.stitchedFrom?.includes?.(entry.id)
  ));
  const ownColIds = [`timeline-${project.id}`, `film-${project.source?.workId}`];
  const active = JSON.stringify([...(jobs.running ?? []), ...(jobs.queued ?? [])]);
  const exports = history.filter(row => row.timelineProjectId === project.id);
  return exports.map(entry => {
    const { id, filename, thumbnail } = entry;
    let reason = null;
    if (typeof id !== 'string' || !id || entry.modelId !== 'timeline' || entry.upscaledFrom || entry.pendingDelete
      || entry.originInstanceId !== 'test-instance' || entry.suppliedByInstanceId
      || !filename.startsWith(`timeline-${project.id.slice(0, 8)}-`) || !filename.endsWith('.mp4')
      || (thumbnail && thumbnail !== `${id}.jpg`)) reason = 'Unverified file or owner';
    else if (incomplete) reason = 'Incomplete reference check';
    else if (project.keptRenders?.includes(id)) reason = 'Kept master';
    else if (reviews.some(review => review.historyId === id)) reason = 'Export review';
    else if (active.includes(id) || active.includes(filename)) reason = 'Active job';
    else if (baselineShared(entry)) reason = 'Shared media';
    else if (collections.some(c => !ownColIds.includes(c.id) &&(c.coverKey === `video:${id}`
      || c.items?.some(item => item.kind === 'video' && item.ref === id)))) reason = 'Saved in another collection';
    else {
      const err = deletableErrorByKey.get(`video:${id}`);
      if (err) reason = err.context?.usages?.some(u => u.source === 'media-release') ? 'Saved release' : 'In use or unavailable';
    }
    return { id, reason };
  });
}

beforeEach(() => {
  state.history = [];
  state.collections = [];
  state.reviews = [];
  state.jobs = { running: [], queued: [] };
  state.usage = { index: {}, unreadFilmTitles: [], unreadableTitles: [] };
  state.fileBackend = false;
  state.activeReviewIds = new Set();
  state.deletableErrorByKey = new Map();
  state.deleteHistoryItem.mockReset();
  state.bulkUpdateCollectionItems.mockClear();
});

afterAll(cleanupTempDataRoots);

describe('renderInventory classification and shared edge cases', () => {
  it('matches baseline reasons and preview hash across all classification rules and edge cases', async () => {
    const project = makeProject({ keptRenders: ['exp-kept', 'exp-precedence'] });
    const entries = [
      makeExport('exp-eligible'),
      makeExport('exp-missing-file'),
      makeExport('exp-wrong-model', { modelId: 'wan' }),
      makeExport('exp-kept'),
      makeExport('exp-review'),
      makeExport('exp-active-id'),
      makeExport('exp-active-file'),
      makeExport('exp-shared-filename'),
      makeExport('exp-shared-thumb'),
      makeExport('exp-shared-upscaled'),
      makeExport('exp-shared-stitched'),
      makeExport('exp-self-stitched', { stitchedFrom: ['exp-self-stitched', 'exp-self-stitched'] }),
      makeExport('exp-self-and-other-stitched', { stitchedFrom: ['exp-self-and-other-stitched'] }),
      makeExport('exp-dup-id'),
      makeExport('exp-col-cover'),
      makeExport('exp-col-item'),
      makeExport('exp-own-col'),
      makeExport('exp-non-video-col'),
      makeExport('exp-in-use'),
      makeExport('exp-release'),
      makeExport('exp-precedence'),
    ];
    for (const entry of entries) {
      if (entry.id !== 'exp-missing-file') await createVideoFile(entry.filename);
    }

    const otherHistory = [
      // Case-insensitive filename collision
      { id: 'other-fn', filename: `${PREFIX}EXP-SHARED-FILENAME.MP4` },
      // Case-insensitive thumbnail collision
      { id: 'other-th', filename: 'other-th.mp4', thumbnail: 'EXP-SHARED-THUMB.JPG' },
      // upscaledFrom link
      { id: 'other-up', filename: 'other-up.mp4', upscaledFrom: 'exp-shared-upscaled' },
      // stitchedFrom link
      { id: 'other-st', filename: 'other-st.mp4', stitchedFrom: ['unrelated', 'exp-shared-stitched'] },
      // Another entry also stitching exp-self-and-other-stitched
      { id: 'other-st2', filename: 'other-st2.mp4', stitchedFrom: ['exp-self-and-other-stitched'] },
      // Duplicate ID in another history object
      { id: 'exp-dup-id', filename: 'different-file.mp4' },
    ];

    state.history = [...entries, ...otherHistory];
    state.reviews = [
      { id: 'rev-1', historyId: 'exp-review' },
      { id: 'rev-prec', historyId: 'exp-precedence' },
    ];
    state.jobs = {
      running: [{ id: 'job-1', targetId: 'exp-active-id' }],
      queued: [{ id: 'job-2', file: `${PREFIX}exp-active-file.mp4` }, { id: 'job-3', ref: 'exp-precedence' }],
    };
    state.collections = [
      { id: `timeline-${PROJECT_ID}`, coverKey: 'video:exp-own-col', items: [{ kind: 'video', ref: 'exp-own-col' }] },
      { id: 'col-cover', coverKey: 'video:exp-col-cover', items: [] },
      { id: 'col-item', items: [{ kind: 'video', ref: 'exp-col-item' }, { kind: 'image', ref: 'exp-non-video-col' }, { kind: 'video', ref: 'exp-precedence' }] },
    ];
    state.deletableErrorByKey.set('video:exp-in-use', new ServerError('in use', { status: 409, code: 'MEDIA_IN_USE', context: { usages: [{ source: 'music-video' }] } }));
    state.deletableErrorByKey.set('video:exp-release', new ServerError('release', { status: 409, code: 'MEDIA_IN_USE', context: { usages: [{ source: 'media-release' }] } }));

    const result = await renderInventory(project);
    const byId = new Map(result.rows.map(row => [row.id, row.reason]));

    expect(byId.get('exp-eligible')).toBeNull();
    expect(byId.get('exp-missing-file')).toBe('Unverified file or owner');
    expect(byId.get('exp-wrong-model')).toBe('Unverified file or owner');
    expect(byId.get('exp-kept')).toBe('Kept master');
    expect(byId.get('exp-review')).toBe('Export review');
    expect(byId.get('exp-active-id')).toBe('Active job');
    expect(byId.get('exp-active-file')).toBe('Active job');
    expect(byId.get('exp-shared-filename')).toBe('Shared media');
    expect(byId.get('exp-shared-thumb')).toBe('Shared media');
    expect(byId.get('exp-shared-upscaled')).toBe('Shared media');
    expect(byId.get('exp-shared-stitched')).toBe('Shared media');
    // Self-reference alone must NOT mark as shared.
    expect(byId.get('exp-self-stitched')).toBeNull();
    // Self-reference plus another entry's reference MUST mark as shared.
    expect(byId.get('exp-self-and-other-stitched')).toBe('Shared media');
    // Duplicate ID in another history record MUST mark as shared.
    expect(byId.get('exp-dup-id')).toBe('Shared media');
    expect(byId.get('exp-col-cover')).toBe('Saved in another collection');
    expect(byId.get('exp-col-item')).toBe('Saved in another collection');
    expect(byId.get('exp-own-col')).toBeNull();
    expect(byId.get('exp-non-video-col')).toBeNull();
    expect(byId.get('exp-in-use')).toBe('In use or unavailable');
    expect(byId.get('exp-release')).toBe('Saved release');
    // Precedence: Kept master wins over review, active job, and collection.
    expect(byId.get('exp-precedence')).toBe('Kept master');

    // Verify preview hash matches exact formula.
    expect(result.preview).toBe(sha256Text(JSON.stringify([project.id, project.updatedAt, result.rows])));

    // Verify parity with baseline classifier on all file-backed rows.
    const expectedBaseline = baselineClassify(project, state.history, state.collections, state.reviews, state.jobs, {
      incomplete: false,
      deletableErrorByKey: state.deletableErrorByKey,
    });
    for (const item of expectedBaseline) {
      if (item.id === 'exp-missing-file') continue;
      expect(byId.get(item.id)).toBe(item.reason);
    }
  });

  it('preserves Incomplete reference check precedence over Kept master', async () => {
    const project = makeProject({ keptRenders: ['exp-1'] });
    const entry = makeExport('exp-1');
    await createVideoFile(entry.filename);
    state.history = [entry];
    state.fileBackend = true;

    const { rows } = await renderInventory(project);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe('Incomplete reference check');
  });

  it('preserves legacy scalar stitchedFrom classification without rescanning valid array rows', async () => {
    const project = makeProject();
    const sharedExport = makeExport('scalar-shared');
    const selfOnlyExport = makeExport('scalar-self', { stitchedFrom: 'scalar-self' });
    const eligibleExport = makeExport('exp-clean');
    await createVideoFile(sharedExport.filename);
    await createVideoFile(selfOnlyExport.filename);
    await createVideoFile(eligibleExport.filename);

    let arrayRowReads = 0;
    const validArrayStitched = new Proxy(['unrelated-1', 'unrelated-2'], {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) arrayRowReads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const scalarReferrer = { id: 'other-scalar', filename: 'other-scalar.mp4', stitchedFrom: 'scalar-shared' };
    const arrayReferrer = { id: 'other-array', filename: 'other-array.mp4', stitchedFrom: validArrayStitched };
    state.history = [sharedExport, selfOnlyExport, eligibleExport, scalarReferrer, arrayReferrer];

    const result = await renderInventory(project);
    // Valid array stitchedFrom row is indexed once in createHistoryShareIndex, never rescanned per export.
    expect(arrayRowReads).toBe(2);
    const byId = new Map(result.rows.map(row => [row.id, row.reason]));
    const expected = baselineClassify(project, state.history, state.collections, state.reviews, state.jobs, {
      incomplete: false,
      deletableErrorByKey: state.deletableErrorByKey,
    });

    expect(byId.get('scalar-shared')).toBe('Shared media');
    expect(byId.get('scalar-self')).toBeNull();
    expect(byId.get('exp-clean')).toBeNull();
    expect(result.rows.map(({ id, reason }) => ({ id, reason }))).toEqual(expected);

    state.deleteHistoryItem.mockImplementation(async () => ({ ok: true }));
    await retireRenders(project, { preview: result.preview });
    const deletedIds = state.deleteHistoryItem.mock.calls.map(([id]) => id);
    expect(deletedIds).not.toContain('scalar-shared');
    expect(deletedIds).toEqual(['scalar-self', 'exp-clean']);
  });

  it('protects legacy scalar keptRenders from retirement in renderInventory, retireRenders, and earlierExports', async () => {
    const project = makeProject({ keptRenders: 'scalar-kept' });
    const keptExport = makeExport('scalar-kept', { createdAt: '2026-06-01T00:00:00.000Z' });
    const otherExport = makeExport('exp-other', { createdAt: '2026-06-02T00:00:00.000Z' });
    await createVideoFile(keptExport.filename);
    await createVideoFile(otherExport.filename);
    state.history = [keptExport, otherExport];

    const result = await renderInventory(project);
    const byId = new Map(result.rows.map(row => [row.id, row.reason]));
    const expected = baselineClassify(project, state.history, state.collections, state.reviews, state.jobs, {
      incomplete: false,
      deletableErrorByKey: state.deletableErrorByKey,
    });

    expect(byId.get('scalar-kept')).toBe('Kept master');
    expect(byId.get('exp-other')).toBeNull();
    expect(result.rows.map(({ id, reason }) => ({ id, reason }))).toEqual(expected);

    state.deleteHistoryItem.mockImplementation(async () => ({ ok: true }));
    await retireRenders(project, { preview: result.preview });
    expect(state.deleteHistoryItem).toHaveBeenCalledTimes(1);
    expect(state.deleteHistoryItem).toHaveBeenCalledWith('exp-other', expect.any(Object));

    const earlier = await earlierExports([project]);
    expect(earlier).toEqual([
      expect.objectContaining({ id: 'scalar-kept', reasons: ['Kept master'] }),
    ]);
  });
});

describe('retireRenders concurrency and replacement checks', () => {
  it('rejects missing or stale preview with 409 CONFLICT', async () => {
    const project = makeProject();
    const entry = makeExport('exp-1');
    await createVideoFile(entry.filename);
    state.history = [entry];

    await expect(retireRenders(project, { preview: 'stale-hash' })).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(state.deleteHistoryItem).not.toHaveBeenCalled();
  });

  it('refuses deletion when an export becomes shared concurrently inside onlyIf', async () => {
    const project = makeProject();
    const entry = makeExport('exp-1');
    await createVideoFile(entry.filename);
    state.history = [entry];
    const { preview } = await renderInventory(project);

    state.deleteHistoryItem.mockImplementationOnce(async (_id, { onlyIf }) => {
      const concurrentHistory = [entry, { id: 'other', filename: entry.filename.toUpperCase() }];
      return { ok: onlyIf(entry, concurrentHistory) };
    });

    await expect(retireRenders(project, { preview })).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(state.bulkUpdateCollectionItems).not.toHaveBeenCalled();
  });

  it('aborts retirement when a newer render replaces replacementId for project.id', async () => {
    const project = makeProject();
    const older = makeExport('exp-old', { createdAt: '2026-06-01T00:00:00.000Z' });
    const replacement = makeExport('exp-rep', { createdAt: '2026-06-02T00:00:00.000Z' });
    const newer = makeExport('exp-newer', { createdAt: '2026-06-03T00:00:00.000Z' });
    await createVideoFile(older.filename);
    await createVideoFile(replacement.filename);
    state.history = [older, replacement];

    state.deleteHistoryItem.mockImplementationOnce(async (_id, { onlyIf }) => {
      const concurrentHistory = [older, replacement, newer];
      return { ok: onlyIf(older, concurrentHistory) };
    });

    await expect(retireRenders(project, { replacementId: replacement.id })).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(state.bulkUpdateCollectionItems).not.toHaveBeenCalled();
  });

  it('retires older export when replacementId remains newest for project.id and ignores self-reference or other projects', async () => {
    const project = makeProject();
    const older = makeExport('exp-old', { createdAt: '2026-06-01T00:00:00.000Z', stitchedFrom: ['exp-old'] });
    const replacement = makeExport('exp-rep', { createdAt: '2026-06-02T00:00:00.000Z' });
    const otherProjectNewer = makeExport('exp-other-proj', { timelineProjectId: 'other-project', createdAt: '2026-06-09T00:00:00.000Z' });
    await createVideoFile(older.filename);
    await createVideoFile(replacement.filename);
    state.history = [older, replacement, otherProjectNewer];

    state.deleteHistoryItem.mockImplementationOnce(async (_id, { onlyIf }) => ({
      ok: onlyIf(older, state.history),
    }));

    await retireRenders(project, { replacementId: replacement.id });
    expect(state.deleteHistoryItem).toHaveBeenCalledTimes(1);
    expect(state.bulkUpdateCollectionItems).toHaveBeenCalledWith(`timeline-${PROJECT_ID}`, { remove: ['video:exp-old'] });
  });
});

describe('an adopted timeline', () => {
  it('retires exports filed before and after "Move to Film" and keeps one the user collected', async () => {
    const project = makeProject({ source: { kind: 'film', workId: 'film-work', independent: true, adoptedTimeline: true } });
    const [before, after, saved] = ['exp-before', 'exp-after', 'exp-saved'].map(id => makeExport(id));
    for (const entry of [before, after, saved]) await createVideoFile(entry.filename);
    state.history = [before, after, saved];
    const item = ref => ({ kind: 'video', ref });
    state.collections = [
      { id: `timeline-${PROJECT_ID}`, items: [item('exp-before'), item('exp-saved')] },
      { id: 'film-film-work', items: [item('exp-after')] },
      { id: 'user-picks', items: [item('exp-saved')] },
    ];
    state.deleteHistoryItem.mockImplementation(async () => ({ ok: true }));

    const { rows, preview } = await renderInventory(project);
    expect(rows.map(row => [row.id, row.reason])).toEqual([
      ['exp-before', null], ['exp-after', null], ['exp-saved', 'Saved in another collection'],
    ]);
    await retireRenders(project, { preview });
    expect(state.deleteHistoryItem.mock.calls.map(([id]) => id)).toEqual(['exp-before', 'exp-after']);
    expect(state.bulkUpdateCollectionItems).toHaveBeenCalledWith(`timeline-${PROJECT_ID}`, { remove: ['video:exp-before'] });
  });
});

describe('earlierExports', () => {
  it('uses pre-indexed keptRenders sets per project alongside reviews and skips latest render', async () => {
    const project = makeProject({ keptRenders: ['exp-old'] });
    const older = makeExport('exp-old', { createdAt: '2026-06-01T00:00:00.000Z' });
    const latest = makeExport('exp-latest', { createdAt: '2026-06-02T00:00:00.000Z' });
    const orphan = makeExport('exp-orphan', { timelineProjectId: 'deleted-project', createdAt: '2026-06-01T00:00:00.000Z' });
    await createVideoFile(older.filename, '1234');
    await createVideoFile(orphan.filename, '123456');
    state.history = [older, latest, orphan];
    state.reviews = [{ id: 'r1', historyId: 'exp-old' }];

    const rows = await earlierExports([project]);
    expect(rows).toEqual([
      expect.objectContaining({ id: 'exp-old', missingTimeline: false, bytes: 4, reasons: ['Export review', 'Kept master'] }),
      expect.objectContaining({ id: 'exp-orphan', missingTimeline: true, bytes: 6, reasons: [] }),
    ]);
  });
});

describe('renderInventory linear scaling regression', () => {
  it('classifies 500 exports against 5,000 history items, 50x200 collections, and 500 reviews without nested scans', async () => {
    const project = makeProject({
      keptRenders: Array.from({ length: 50 }, (_, i) => `exp-${i * 10}`),
    });
    const exports = [];
    for (let i = 0; i < 500; i++) {
      const entry = makeExport(`exp-${i}`, { createdAt: `2026-06-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z` });
      exports.push(entry);
    }
    await mkdir(PATHS.videos, { recursive: true });
    await Promise.all(exports.map(entry => writeFile(join(PATHS.videos, entry.filename), 'x')));

    const fillerHistory = Array.from({ length: 4500 }, (_, i) => ({
      id: `hist-${i}`,
      filename: i === 100 ? `${PREFIX}EXP-17.MP4` : `hist-${i}.mp4`,
      thumbnail: i === 200 ? 'EXP-23.JPG' : `hist-${i}.jpg`,
      ...(i === 300 ? { upscaledFrom: 'exp-29' } : {}),
      ...(i === 400 ? { stitchedFrom: ['hist-1', 'exp-31'] } : {}),
    }));
    const rawHistory = [...exports, ...fillerHistory];
    const rawCollections = Array.from({ length: 50 }, (_, c) => ({
      id: `col-${c}`,
      coverKey: c === 5 ? 'video:exp-37' : `video:hist-${c}`,
      items: Array.from({ length: 200 }, (_, j) => ({
        kind: 'video',
        ref: c === 10 && j === 150 ? 'exp-41' : `hist-${c * 200 + j}`,
      })),
    }));
    const rawReviews = Array.from({ length: 500 }, (_, i) => ({
      id: `rev-${i}`,
      historyId: i < 50 ? `exp-${i * 9 + 1}` : `hist-${i}`,
    }));

    // Track array element reads to fail immediately if nested linear scans are reintroduced.
    let historyReads = 0;
    let collectionReads = 0;
    let reviewReads = 0;
    const countReads = (arr, onRead) => new Proxy(arr, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) onRead();
        return Reflect.get(target, prop, receiver);
      },
    });
    state.history = countReads(rawHistory, () => { historyReads++; });
    state.collections = countReads(rawCollections, () => { collectionReads++; });
    state.reviews = countReads(rawReviews, () => { reviewReads++; });

    const result = await renderInventory(project);
    const expected = baselineClassify(project, rawHistory, rawCollections, rawReviews, state.jobs, {
      incomplete: false,
      deletableErrorByKey: state.deletableErrorByKey,
    });

    expect(result.rows.map(({ id, reason }) => ({ id, reason }))).toEqual(expected);
    // Linear scans: history read twice (filter owned + build share index), collections once, reviews once.
    expect(historyReads).toBeLessThanOrEqual(rawHistory.length * 3);
    expect(collectionReads).toBeLessThanOrEqual(rawCollections.length * 2);
    expect(reviewReads).toBeLessThanOrEqual(rawReviews.length * 2);
  });
});
