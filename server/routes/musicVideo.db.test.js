import { randomUUID } from 'node:crypto';
import express from '../lib/http/index.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { captureMusicVideoEvidence } from '../lib/musicVideo/musicVideoDependencies.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-music-video-completion-' });
vi.mock('../lib/fileUtils.js', async (importOriginal) => makeProxy(await importOriginal()));
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createRecordStoreBackendSelector: (options) => actual.createRecordStoreBackendSelector(
    options.label === 'Music Video' ? { ...options, isTestMode: () => false } : options,
  ) };
});

const { hydration, headerQueries } = vi.hoisted(() => ({ hydration: [], headerQueries: [] }));
vi.mock('../lib/db.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, query: async (sql, params) => {
    const result = await actual.query(sql, params);
    if (/\bFROM music_video_projects\b/.test(sql) && result.fields.some(({ name }) => name === 'data')) {
      hydration.push(result.rows.map(({ id, data }) => ({ id, productionReview: data.productionReview })));
    }
    if (/\bFROM music_video_projects\b/.test(sql) && /\bpage_created_at AS "createdAt"/.test(sql)) headerQueries.push(sql);
    return result;
  } };
});

const health = await checkHealth();
const runDb = requireDbOrSkip('routes/musicVideo.db.test', health.connected, health.error);
if (runDb) await ensureSchema();
const { persist } = await import('../services/musicVideo/projects/projectsDB.js');
const { default: musicVideoRouter } = await import('./musicVideo/index.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRouter);
app.use(errorMiddleware);

const ids = [];
let search;
async function seed(day, fields) {
  const id = `mv-${randomUUID()}`;
  const createdAt = `2026-01-${day}T00:00:00.000Z`;
  ids.push(id);
  await persist(query, { id, name: search, status: 'draft', scenes: [], createdAt, updatedAt: createdAt, ...fields });
  return id;
}

const mark = async (id, state, status = 200) => {
  const result = await request(app).put(`/api/music-video/${id}/completion`).send({ state });
  expect(result.status).toBe(status);
  return result.body;
};

async function page(statusFilter, cursor = '') {
  const query = new URLSearchParams({ summary: '1', q: search.toUpperCase(), limit: '1', cursor });
  if (statusFilter) query.set('statusFilter', statusFilter);
  const response = await request(app).get(`/api/music-video?${query}`);
  expect(response.status).toBe(200);
  return response.body;
}

afterAll(async () => {
  try {
    await close();
  } finally {
    await cleanup();
  }
});

describe.skipIf(!runDb)('PostgreSQL Music Video completion summaries', () => {
  beforeEach(() => {
    search = `Completion ${randomUUID()}`;
  });
  afterEach(async () => {
    if (!ids.length) return;
    await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [ids]);
    ids.length = 0;
  });

  it('applies manual marks before searching and paginating, then falls back to automatic status on clear', async () => {
    const approvals = { art: { basis: 'reviewed-art' } };
    const reopened = await seed('05', { status: 'complete', renderHistoryId: 'render-reopened', productionReview: {
      approvals,
      reviewedRevisions: { 'reviewed-art': { draft: { visualLanguage: 'Example direction' } } },
      approvalHistory: [{ stage: 'art', basis: 'reviewed-art' }],
    } });
    const completed = await seed('04', { renderHistoryId: 'render-manual' });
    const noFinal = await seed('03', { completion: { state: 'complete', markedAt: '2026-01-03' } });
    const automatic = await seed('02', { status: 'complete', renderHistoryId: 'render-auto' });
    await seed('06', { name: 'Different title', status: 'complete', renderHistoryId: 'render-unmatched' });

    await mark(reopened, 'in-progress');
    await mark(completed, 'complete');
    expect(await mark(noFinal, 'complete', 409)).toMatchObject({ code: 'MUSIC_VIDEO_NO_FINAL_RENDER' });

    hydration.length = 0;
    expect(await page('in-progress')).toMatchObject({ items: [{ id: reopened, isCompleted: false }], total: 2, offset: 0, nextCursor: '1' });
    expect(await page('in-progress', '1')).toMatchObject({ items: [{ id: noFinal, isCompleted: false }], total: 2, offset: 1, nextCursor: null });
    expect(await page('completed')).toMatchObject({ items: [{ id: completed, isCompleted: true }], total: 2, offset: 0, nextCursor: '1' });
    expect(await page('completed', '1')).toMatchObject({ items: [{ id: automatic, isCompleted: true }], total: 2, offset: 1, nextCursor: null });
    expect(await page('completed', '2')).toMatchObject({ items: [], total: 2, offset: 2, nextCursor: null });
    expect(hydration.map(rows => rows.map(({ id }) => id))).toEqual([[reopened], [noFinal], [completed], [automatic]]);
    expect(hydration[0]).toEqual([{ id: reopened, productionReview: { approvals } }]);

    await mark(reopened, 'auto');
    await mark(completed, 'auto');
    expect(await page('in-progress')).toMatchObject({ items: [{ id: completed, isCompleted: false }], total: 2, nextCursor: '1' });
    expect(await page('completed')).toMatchObject({ items: [{ id: reopened, isCompleted: true }], total: 2, nextCursor: '1' });
  });

  it('archives one version before paging, then restores its prior completion without changing its render', async () => {
    const root = await seed('02', { status: 'complete', renderHistoryId: 'final-root' });
    const scrap = await seed('04', { rootProjectId: root, version: 2, renderHistoryId: 'scrap-final' });
    const older = await seed('01', { libraryArchived: true });
    await mark(scrap, 'complete');
    const archive = archived => request(app).put(`/api/music-video/${scrap}/library-archive`).send({ archived });
    const remove = () => request(app).delete(`/api/music-video/${scrap}`);
    expect(await remove()).toMatchObject({ status: 409, body: { code: 'MUSIC_VIDEO_ARCHIVE_REQUIRED' } });
    const moved = await archive(true);
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({
      id: scrap, libraryArchived: true, status: 'draft', completion: { state: 'complete' }, renderHistoryId: 'scrap-final',
    });
    expect(await page('all')).toMatchObject({ total: 1, items: [{ id: root }] });
    expect(await page('completed')).toMatchObject({ total: 1, items: [{ id: root }] });
    expect(await page('in-progress')).toMatchObject({ total: 0, items: [] });
    expect(await page('archived')).toMatchObject({ total: 2, nextCursor: '1', items: [{ id: scrap, libraryArchived: true }] });
    expect(await page('archived', '1')).toMatchObject({ total: 2, nextCursor: null, items: [{ id: older }] });
    const navIds = async () => {
      const response = await request(app).get('/api/music-video/names');
      expect(response.status).toBe(200);
      return response.body.map(({ id }) => id);
    };
    expect(await navIds()).toEqual([root]);
    const restored = await archive(false);
    expect(restored.status).toBe(200);
    expect(await page('completed')).toMatchObject({ total: 2, items: [{ id: scrap, libraryArchived: false, isCompleted: true }] });
    expect(await page('archived')).toMatchObject({ total: 1, items: [{ id: older }] });
    expect(await navIds()).toEqual([root, scrap]);
    expect((await remove()).status).toBe(409);
    expect((await archive(true)).status).toBe(200);
    expect((await remove()).status).toBe(200);
    expect(await page('archived')).toMatchObject({ total: 1, items: [{ id: older }] });
  });

  it('filters and sorts a name search using project mirrors alone', async () => {
    await seed('02', {});
    const newest = await seed('05', {});
    await seed('06', { name: 'Different title' });
    headerQueries.length = 0;
    expect(await page()).toMatchObject({ items: [{ id: newest }], total: 2, nextCursor: '1' });
    expect(headerQueries).toHaveLength(1);
    expect(headerQueries[0]).not.toMatch(/\bdata\b/);
  });

  it('keeps stale automatic renders in progress when the director clears a complete mark', async () => {
    const stale = await seed('07', {
      status: 'complete',
      renderHistoryId: 'render-stale',
      uploadedAudioFilename: 'replacement.mp3',
      renderDependencies: captureMusicVideoEvidence({ uploadedAudioFilename: 'original.mp3' }),
    });

    expect(await page('in-progress')).toMatchObject({ items: [{ id: stale, isCompleted: false }] });
    await mark(stale, 'complete');
    expect(await page('completed')).toMatchObject({ items: [{ id: stale, isCompleted: true }] });
    await mark(stale, 'auto');
    expect(await page('in-progress')).toMatchObject({ items: [{ id: stale, isCompleted: false }] });
  });
});
