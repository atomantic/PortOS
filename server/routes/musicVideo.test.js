import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { ServerError } from '../lib/errorHandler.js';
import { invalidateProjectCards } from '../services/musicVideo/projects/projectCardCache.js';
import { captureMusicVideoEvidence } from '../lib/musicVideo/musicVideoDependencies.js';
import { mkdtemp, open, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';

vi.mock('../services/musicVideo/sharingCopy.js', () => ({ getSharingCopy: vi.fn(), prepareSharingCopy: vi.fn(), sharingCopyDownload: vi.fn() }));
import { sharingCopyDownload } from '../services/musicVideo/sharingCopy.js';

vi.mock('../services/musicVideo/render/finalRenderFile.js', () => ({
  resolveRenderVideoFile: vi.fn(),
  associateAdoptedFinal: vi.fn(async () => {}),
}));
import { associateAdoptedFinal, resolveRenderVideoFile } from '../services/musicVideo/render/finalRenderFile.js';

vi.mock('../services/musicVideo/projects/projects.js', () => ({
  listProjects: vi.fn(async () => [{ id: 'mv-1', name: 'A' }]),
  listProjectCardHeaders: vi.fn(),
  getProjectSummariesByIds: vi.fn(),
  describeListedProjects: vi.fn(async projects => projects),
  listProjectNames: vi.fn(async () => [{ id: 'mv-1', name: 'A' }]),
  listMidiSourceRows: vi.fn(),
  listProjectPage: vi.fn(),
  listProjectVersionPage: vi.fn(),
  getProject: vi.fn(),
  createProject: vi.fn(async (d) => ({ id: 'mv-new', ...d })),
  updateProject: vi.fn(async (id, p) => ({ id, ...p })),
  deleteProject: vi.fn(async () => ({ ok: true })),
  setProjectAnalysis: vi.fn(async (id, analysis) => ({ id, audioAnalysis: analysis, status: 'analyzed' })),
  setProjectSections: vi.fn(async (id, sections) => ({ id, audioAnalysis: { sections } })),
  mutateProjectRecord: vi.fn(),
  // Scene takes (#8965) — exercised against the real store in musicVideoTakes.test.js.
  appendTakesAcrossScenes: vi.fn(),
}));

// Board edits answer with an edit result (projectBoardEdits.js); the store writes behind them are doubled above.
vi.mock('../services/musicVideo/projects/projectBoardEdits.js', () => ({
  updateProject: vi.fn(async () => ({ edit: { updatedAt: 't1', sceneIds: [], scenes: [], project: {}, removed: [] } })),
  addProjectScene: vi.fn(async (_id, s) => ({ scene: { sceneId: 'mvs-1', order: 0, ...s }, edit: { updatedAt: 't1', sceneIds: ['mvs-1'], scenes: [], project: {}, removed: [] } })),
  updateScene: vi.fn(async (_id, sceneId, p) => ({ scene: { sceneId, ...p }, edit: { updatedAt: 't1', sceneIds: [sceneId], scenes: [{ sceneId, ...p }], project: {}, removed: [] } })),
  deleteScene: vi.fn(async (id) => ({ project: { id, scenes: [] }, edit: { updatedAt: 't1', sceneIds: [], scenes: [], project: {}, removed: [] } })),
  reorderProjectScenes: vi.fn(async (id, ids) => ({ project: { id }, edit: { updatedAt: 't1', sceneIds: ids, scenes: ids.map((sceneId, order) => ({ sceneId, order })), project: {}, removed: [] } })),
  // Vary wipes (#14831) — the run itself is exercised in services/musicVideo/render/render.transitions.test.js.
  varyProjectWipes: vi.fn(async () => ({ project: { updatedAt: 't1' }, scenes: [{ sceneId: 'a', wipeOut: { style: 'star' }, transitionOut: null, takes: [] }], edit: { updatedAt: 't1', sceneIds: ['a'], scenes: [], project: {}, removed: [] } })),
  // Scene split (#8977) — exercised against the real store in musicVideoSceneSplit.test.js.
  splitProjectScene: vi.fn(),
  mergeProjectNextScene: vi.fn(),
  mergeProjectPreviousScene: vi.fn(),
  // Scene takes (#8965) — exercised against the real store in musicVideoTakes.test.js.
  appendSceneTakes: vi.fn(),
  selectSceneTake: vi.fn(),
  reviewSceneTake: vi.fn(),
  markMediaPoolAssets: vi.fn(),
  previewProjectPacingRecut: vi.fn(),
  recutProjectToPacing: vi.fn(),
}));

vi.mock('../services/musicVideo/projects/projectFilmActions.js', () => ({
  listProjectCompletion: vi.fn(async () => []),
  cloneProject: vi.fn(async (id, options) => ({
    id: 'mv-clone', name: options.name || 'A v2', version: 2, parentProjectId: id,
  })),
  refreshSongStyleFromSuno: vi.fn(),
}));

// Keeps the real `buildManualAnalysisFromCached` (pure arithmetic, worth
// exercising for real) and only stubs the two ffmpeg-decode-backed functions.
vi.mock('../lib/audioAnalysis.js', async (importOriginal) => ({
  ...(await importOriginal()),
  analyzeAudioFile: vi.fn(),
  analyzeAudioFileManual: vi.fn(),
}));

vi.mock('../services/tracks/index.js', () => ({
  getTrack: vi.fn(),
}));

// Mock the render service so the route test doesn't pull the real ffmpeg/
// video-history/spawn graph; the route's job is to dispatch + stream.
vi.mock('../services/musicVideo/render/render.js', () => ({
  renderMusicVideo: vi.fn(async () => ({ jobId: 'job-1' })),
  attachRenderSseClient: vi.fn(() => true),
  cancelRender: vi.fn(() => true),
  getActiveRenderJobId: vi.fn(() => null),
}));

// Same posture for the draft excerpt render (#8986) — the route's job is to
// validate + dispatch + stream; the ffmpeg/overlay pipeline is covered in
// excerptRender.js's own tests, and note/delete persistence in
// musicVideoExcerpt.test.js against the real file-backed store.
vi.mock('../services/musicVideo/render/excerptRender.js', () => ({
  startExcerptRender: vi.fn(async () => ({ jobId: 'mve-job-1', excerptId: 'mve-job-1' })),
  attachExcerptRenderSseClient: vi.fn(() => true),
  cancelExcerptRender: vi.fn(() => true),
}));
vi.mock('../services/musicVideo/render/excerptService.js', () => ({
  deleteExcerpt: vi.fn(async (id) => ({ id })),
  addReviewNote: vi.fn(async (id, _excerptId, input) => ({ project: { id }, note: { id: 'mvn-1', ...input } })),
  editReviewNote: vi.fn(async (id, _excerptId, noteId, patch) => ({ project: { id }, note: { id: noteId, ...patch } })),
  deleteReviewNote: vi.fn(async (id) => ({ id })),
}));

// Mock the MuScriptor transcription service so the route test doesn't depend
// on a provisioned venv; the route's job is to validate + resolve + dispatch.
vi.mock('../services/audioMidiTranscription.js', () => ({
  startMidiTranscription: vi.fn(async () => ({ jobId: 'midi-job-1', model: 'medium' })),
  attachMidiTranscriptionSseClient: vi.fn(() => true),
  cancelMidiTranscription: vi.fn(() => true),
  getActiveMidiTranscriptionJobId: vi.fn(() => null),
}));

vi.mock('../services/musicVideo/lyrics/lyricAlign.js', () => ({
  alignProjectLyrics: vi.fn(async (id, opts) => ({ id, lyricCues: [], cueId: opts?.cueId || null })),
}));

vi.mock('../services/musicVideo/lyrics/lyricVerify.js', () => ({
  verifyPrerequisites: vi.fn(async () => 'stem.wav'),
  verifyLyricSheet: vi.fn(async () => ({ extraPhrases: [], unsungCues: [] })),
}));

vi.mock('../services/musicVideo/planner.js', () => ({
  planProject: vi.fn(async (id) => ({
    project: { id, scenes: [{ sceneId: 'mvs-1' }] },
    scenesAdded: 1,
    promptsSeeded: false,
    promptsSkippedReason: 'no-provider',
  })),
}));

import * as store from '../services/musicVideo/projects/projects.js';
import * as boardEdits from '../services/musicVideo/projects/projectBoardEdits.js';
import * as filmActions from '../services/musicVideo/projects/projectFilmActions.js';
// One handle over the three doubled modules: each name lives in exactly one of them, except
// updateProject, whose plain store form the project routes assert on (the edit form is boardEdits.updateProject).
const svc = { ...boardEdits, ...filmActions, ...store };
import { analyzeAudioFile, analyzeAudioFileManual } from '../lib/audioAnalysis.js';
import { getTrack } from '../services/tracks/index.js';
import * as renderSvc from '../services/musicVideo/render/render.js';
import * as excerptRenderSvc from '../services/musicVideo/render/excerptRender.js';
import * as excerptSvc from '../services/musicVideo/render/excerptService.js';
import * as midiSvc from '../services/audioMidiTranscription.js';
import { planProject } from '../services/musicVideo/planner.js';
import { alignProjectLyrics } from '../services/musicVideo/lyrics/lyricAlign.js';
import { verifyPrerequisites, verifyLyricSheet } from '../services/musicVideo/lyrics/lyricVerify.js';
import musicVideoRoutes from './musicVideo/index.js';
import { MUSIC_VIDEO_MAX_SUBJECTS } from '../lib/musicVideo/musicVideoLimits.js';
import { DIRECTOR_STARTED } from '../services/musicVideo/productionReview.js';

vi.mock('../services/musicVideo/referenceBreakdown.js', () => ({ inspectMusicVideoReference: vi.fn() }));
import { inspectMusicVideoReference } from '../services/musicVideo/referenceBreakdown.js';
vi.mock('../services/musicVideo/filmCopy.js', () => ({ previewFilmCopy: vi.fn(), createFilmCopy: vi.fn() }));
import { previewFilmCopy, createFilmCopy } from '../services/musicVideo/filmCopy.js';

describe('musicVideo routes', () => {
  let app;
  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/music-video', musicVideoRoutes);
    vi.clearAllMocks();
    invalidateProjectCards();
    svc.listProjectCardHeaders.mockImplementation(async () => (await svc.listProjects()).map(
      ({ id, name, createdAt, updatedAt, status, completion, libraryArchived, renderHistoryId, renderDependencies }) => ({
        id, name, createdAt, updatedAt, status, completion, libraryArchived, renderHistoryId, needsCompletionCheck: Boolean(renderDependencies),
      }),
    ));
    svc.getProjectSummariesByIds.mockImplementation(async ids => (await svc.listProjects())
      .filter(project => ids.includes(project.id)).map(project => ({ project })));
    svc.listProjectPage.mockImplementation(async ({ limit, offset, compare, filter }) => {
      const projects = [...await svc.listProjects()].filter(filter || (() => true));
      if (compare) projects.sort(compare);
      return { items: projects.slice(offset, offset + limit), total: projects.length, limit, offset };
    });
  });

  it('keeps Film preview read-only and requires an explicit, validated revision to create a copy', async () => {
    const endpoint = '/api/music-video/mv-1/film-copy';
    const revision = 'b'.repeat(64);
    previewFilmCopy.mockResolvedValue({ revision, blockers: [] });
    expect((await request(app).get(endpoint)).body.revision).toBe(revision);
    expect(previewFilmCopy).toHaveBeenCalledWith('mv-1');
    expect((await request(app).get(endpoint + '?apply=1')).status).toBe(400);
    expect((await request(app).post(endpoint + '?apply=1').send({ revision })).status).toBe(400);
    for (const input of [{}, { revision: 'old' }, { revision, title: 'changed' }]) {
      expect((await request(app).post(endpoint).send(input)).status).toBe(400);
    }
    expect(createFilmCopy).not.toHaveBeenCalled();
    createFilmCopy.mockResolvedValueOnce({ created: true }).mockResolvedValueOnce({ created: false });
    expect((await request(app).post(endpoint).send({ revision })).status).toBe(201);
    expect(createFilmCopy).toHaveBeenCalledWith('mv-1', revision, { signal: expect.any(AbortSignal) });
    expect((await request(app).post(endpoint).send({ revision })).status).toBe(200);
  });

  it('analyzes a gallery filename for an existing project and rejects other source types', async () => {
    const endpoint = '/api/music-video/mv-1/reference-breakdown';
    for (const input of [{ filename: '../outside.mp4' }, { filename: 'local.mp4', url: 'https://example.test/video' }]) {
      const invalid = await request(app).post(endpoint).send(input);
      expect(invalid.status).toBe(400);
    }
    svc.getProject.mockResolvedValueOnce(null);
    expect((await request(app).post(endpoint).send({ filename: 'local.mp4' })).status).toBe(404);
    expect(inspectMusicVideoReference).not.toHaveBeenCalled();
    svc.getProject.mockResolvedValueOnce({ id: 'mv-1' });
    inspectMusicVideoReference.mockResolvedValueOnce({ segments: [], cutStatus: 'failed' });
    const valid = await request(app).post(endpoint).send({ filename: 'local.mp4' });
    expect(valid.status).toBe(200);
    expect(valid.body).toEqual({ segments: [], cutStatus: 'failed' });
    expect(inspectMusicVideoReference).toHaveBeenCalledExactlyOnceWith('local.mp4');
  });

  // Uniquely catches the unpaged list going back to every project's full record (#16210),
  // which ran past 100 MB on a real install while nothing read it.
  it('GET / lists every project as its summary, never the full record', async () => {
    svc.listProjectCardHeaders.mockResolvedValueOnce([{ id: 'mv-1', name: 'A' }]);
    svc.getProjectSummariesByIds.mockResolvedValueOnce([{ project: { id: 'mv-1', name: 'A',
      scenes: [{ sceneId: 's1', takes: [{ takeId: 't1', prompt: 'long composed prompt' }] }],
      productionReview: { draft: { storyboard: [] } } } }]);
    const r = await request(app).get('/api/music-video');
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(1);
    expect(r.body[0]).toMatchObject({ id: 'mv-1', name: 'A', stage: expect.any(String) });
    for (const heavy of ['scenes', 'productionReview', 'productionReadiness']) expect(r.body[0]).not.toHaveProperty(heavy);
    expect(svc.listProjects).not.toHaveBeenCalled();
  });

  it('GET / takes view beside summary: full returns records, summary the cursor-paged cards', async () => {
    expect((await request(app).get('/api/music-video?view=full')).body).toMatchObject([{ id: 'mv-1', name: 'A' }]);
    svc.listProjects.mockClear();
    expect((await request(app).get('/api/music-video?view=bogus')).status).toBe(400);
    expect(svc.listProjects).not.toHaveBeenCalled();
  });

  it('GET /names serves sidebar rows with completion state instead of treating "names" as a project id', async () => {
    svc.listProjectCardHeaders.mockResolvedValue([
      { id: 'mv-1', name: 'A', status: 'complete', libraryArchived: false },
      { id: 'mv-2', name: 'B', status: 'draft', libraryArchived: false },
      { id: 'mv-3', name: 'Archived', status: 'complete', libraryArchived: true },
    ]);
    const r = await request(app).get('/api/music-video/names');
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { id: 'mv-1', name: 'A', isCompleted: true },
      { id: 'mv-2', name: 'B', isCompleted: false },
    ]);
    expect(svc.getProject).not.toHaveBeenCalled();
  });

  it('GET /:id carries server-computed productionReadiness so stages derive from one record (#10136)', async () => {
    svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A' });
    const r = await request(app).get('/api/music-video/mv-1');
    expect(r.status).toBe(200);
    expect(r.body.productionReadiness).toMatchObject({
      art: { approved: false }, storyboard: { approved: false }, proof: { approved: false },
    });
  });

  it('PUT /:id/completion stamps the mark server-side, refuses complete without a final render, and clears it', async () => {
    svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: 'final-1' });
    const r = await request(app).put('/api/music-video/mv-1/completion').send({ state: 'complete' });
    expect(r.status).toBe(200);
    expect(svc.updateProject.mock.calls[0][1]).toEqual({ completion: { state: 'complete', markedAt: expect.any(String) } });
    expect(r.body.productionReadiness).toBeDefined();
    await request(app).put('/api/music-video/mv-1/completion').send({ state: 'in-progress' });
    expect(svc.updateProject.mock.calls[1][1].completion.state).toBe('in-progress');
    await request(app).put('/api/music-video/mv-1/completion').send({ state: 'auto' });
    expect(svc.updateProject.mock.calls[2][1]).toEqual({ completion: null });
    expect((await request(app).put('/api/music-video/mv-1/completion').send({ state: 'complete', markedAt: '2020-01-01' })).status).toBe(400);
    expect((await request(app).put('/api/music-video/mv-1/completion').send({ state: 'done' })).status).toBe(400);

    svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: null });
    const refused = await request(app).put('/api/music-video/mv-1/completion').send({ state: 'complete' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('MUSIC_VIDEO_NO_FINAL_RENDER');
    expect((await request(app).put('/api/music-video/mv-1/completion').send({ state: 'in-progress' })).status).toBe(200);
  });

  it('archives by explicit Boolean without touching project status or completion', async () => {
    const url = '/api/music-video/mv-1/library-archive';
    expect((await request(app).put(url).send({ archived: 'true' })).status).toBe(400);
    expect((await request(app).put(url).send({ archived: true, status: 'complete' })).status).toBe(400);
    expect(svc.updateProject).not.toHaveBeenCalled();
    svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', libraryArchived: true });
    expect((await request(app).put(url).send({ archived: true })).body).toMatchObject({ libraryArchived: true });
    expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { libraryArchived: true });
  });

  it('lists a marked project by its mark, whatever its final render says', async () => {
    const markedAt = '2026-03-02T00:00:00.000Z';
    svc.listProjects.mockResolvedValue([
      { id: 'stale-marked', status: 'complete', renderHistoryId: 'r1', completion: { state: 'complete', markedAt }, createdAt: '2026-03-01' },
      { id: 'done-reopened', status: 'complete', renderHistoryId: 'r2', completion: { state: 'in-progress', markedAt }, createdAt: '2026-02-01' },
      { id: 'no-final', status: 'draft', completion: { state: 'complete', markedAt }, createdAt: '2026-01-01' },
    ]);
    const completed = await request(app).get('/api/music-video?summary=1&statusFilter=completed');
    expect(completed.body).toMatchObject({ total: 1, items: [{ id: 'stale-marked', isCompleted: true }] });
    const progress = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress');
    expect(progress.body.items.map(({ id }) => id)).toEqual(['done-reopened', 'no-final']);
  });

  it('GET /midi-sources preserves track order, timestamp ties, and the selected project for read-through', async () => {
    const source = (id, trackId, createdAt) => ({
      id, name: id, trackId,
      midiTranscription: { filename: `${id}.mid`, model: 'm', createdAt },
    });
    svc.listMidiSourceRows.mockResolvedValueOnce([
      source('mv-old', 't1'),
      source('mv-other', 't2', '2026-01-05'),
      source('mv-new', 't1', '2026-02-01'),
      source('mv-tie', 't1', '2026-02-01'),
      source('mv-missing-date', 't1'),
      source('mv-undated', 't3'),
      source('mv-null-date', 't3', null),
      source('mv-unlinked', null, '2026-03-01'),
      { ...source('mv-empty-file', 't4'), midiTranscription: { filename: '' } },
    ]);
    const r = await request(app).get('/api/music-video/midi-sources');
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { trackId: 't1', id: 'mv-new', name: 'mv-new', midiTranscription: { filename: 'mv-new.mid', model: 'm', createdAt: '2026-02-01' } },
      { trackId: 't2', id: 'mv-other', name: 'mv-other', midiTranscription: { filename: 'mv-other.mid', model: 'm', createdAt: '2026-01-05' } },
      { trackId: 't3', id: 'mv-undated', name: 'mv-undated', midiTranscription: { filename: 'mv-undated.mid', model: 'm' } },
    ]);
    expect(svc.listProjects).not.toHaveBeenCalled();
    expect(svc.getProject).not.toHaveBeenCalled();

    const winner = r.body.find(({ trackId }) => trackId === 't1');
    svc.getProject.mockResolvedValueOnce({
      ...winner, midiTranscription: { ...winner.midiTranscription, notes: [1, 2] },
    });
    const detail = await request(app).get(`/api/music-video/${winner.id}`);
    expect(detail.status).toBe(200);
    expect(svc.getProject).toHaveBeenCalledWith('mv-new', { summary: true });
    expect(detail.body.midiTranscription).toEqual({ ...winner.midiTranscription, notes: [1, 2] });
  });

  it('GET / returns a bounded envelope when pagination is requested', async () => {
    svc.listProjects.mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, i) => ({ id: `mv-${i}`, name: `P${i}` }))
    );
    const r = await request(app).get('/api/music-video?limit=2&offset=1');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(2);
    expect(r.body.items[0].id).toBe('mv-1');
    expect(r.body.total).toBe(5);
    expect(r.body.limit).toBe(2);
    expect(r.body.offset).toBe(1);
    expect(svc.listProjectPage.mock.calls[0][0]).not.toHaveProperty('summary');
  });

  it('GET /?summary=1 returns bounded summary projections with cursor pagination (#10169)', async () => {
    const p1 = {
      id: 'mv-older',
      name: 'Older Project',
      version: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      scenes: [{ sceneId: 's1' }],
      productionRuns: [{ status: 'complete', usage: { spentUsd: 1.25 } }],
    };
    const p2 = {
      id: 'mv-newer',
      name: 'Newer Project',
      version: 2,
      rootProjectId: 'mv-root',
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
      scenes: [{ sceneId: 's1' }, { sceneId: 's2' }],
      productionRuns: [{ status: 'running', limits: { spendCapUsd: 5.0 }, usage: { spentUsd: 0.5 } }],
    };
    svc.listProjects.mockResolvedValue([p1, p2]);

    // Page 1: limit=1
    const r1 = await request(app).get('/api/music-video?summary=1&limit=1');
    expect(r1.status).toBe(200);
    expect(r1.body.total).toBe(2);
    expect(r1.body.limit).toBe(1);
    expect(r1.body.offset).toBe(0);
    expect(r1.body.nextCursor).toBe('1');
    expect(r1.body.items).toHaveLength(1);
    expect(svc.getProjectSummariesByIds).toHaveBeenCalledWith(['mv-newer'], { withRevision: true });

    const first = r1.body.items[0];
    expect(first.id).toBe('mv-newer');
    expect(first.name).toBe('Newer Project');
    expect(first.version).toBe(2);
    expect(first.rootProjectId).toBe('mv-root');
    expect(first.versionRoot).toBe('mv-root');
    expect(first.stage).toBe('produce');
    expect(first.status).toBe('draft');
    expect(first.runStatus).toBe('running');
    expect(first.spend).toMatchObject({ spentUsd: 0.5, capUsd: 5.0, autopilot: 0.5, manual: 0, autoReview: 0 });
    expect(first.updatedAt).toBe('2026-02-01T00:00:00Z');
    expect(first.scenes).toBeUndefined();

    // Page 2: limit=1, cursor=1
    const r2 = await request(app).get(`/api/music-video?summary=1&limit=1&cursor=${r1.body.nextCursor}`);
    expect(r2.status).toBe(200);
    expect(r2.body.total).toBe(2);
    expect(r2.body.offset).toBe(1);
    expect(r2.body.nextCursor).toBeNull();
    expect(r2.body.items).toHaveLength(1);
    expect(r2.body.items[0].id).toBe('mv-older');
  });

  it('pages version family identities independently from status and search', async () => {
    svc.listProjectVersionPage
      .mockResolvedValueOnce({ offset: 0, limit: 1, total: 2, items: [{ id: 'fork', rootProjectId: 'root', name: 'Renamed Fork', version: 2 }] })
      .mockResolvedValueOnce({ offset: 1, limit: 1, total: 2, items: [{ id: 'root', rootProjectId: 'root', name: 'Original', version: 1 }] });
    const first = await request(app).get('/api/music-video?summary=1&versionRoot=root&limit=1&q=Another&statusFilter=completed');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ total: 2, nextCursor: '1', items: [{ id: 'fork', rootProjectId: 'root', name: 'Renamed Fork', version: 2 }] });
    expect(svc.listProjectVersionPage).toHaveBeenCalledWith('root', expect.objectContaining({ limit: 1, offset: 0 }));
    expect(svc.listProjectPage).not.toHaveBeenCalled();
    const second = await request(app).get('/api/music-video?summary=1&versionRoot=root&limit=1&cursor=1');
    expect(second.body).toMatchObject({ total: 2, nextCursor: null, items: [{ id: 'root', rootProjectId: 'root', name: 'Original', version: 1 }] });
  });

  it('filters project status before paging and keeps missing and failed statuses in progress', async () => {
    svc.listProjects.mockResolvedValue([
      { id: 'done', status: 'complete', createdAt: '2026-03-01' },
      { id: 'failed', status: 'failed', createdAt: '2026-02-01' },
      { id: 'draft', createdAt: '2026-01-01' },
    ]);
    const progress = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress&limit=1');
    expect(progress.body).toMatchObject({ total: 2, nextCursor: '1', items: [{ id: 'failed' }] });
    const next = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress&limit=1&cursor=1');
    expect(next.body).toMatchObject({ total: 2, nextCursor: null, items: [{ id: 'draft' }] });
    const completed = await request(app).get('/api/music-video?summary=1&statusFilter=completed');
    expect(completed.body).toMatchObject({ total: 1, items: [{ id: 'done' }] });
    expect((await request(app).get('/api/music-video?summary=1&statusFilter=unknown')).status).toBe(400);
  });

  it('sorts the summary page by last update or name before paging and keeps created-first as the default', async () => {
    const days = (n) => `2026-03-${String(n).padStart(2, '0')}T00:00:00.000Z`;
    // Ten unfinished projects; the oldest-created one (p1) was edited most recently.
    svc.listProjects.mockResolvedValue(Array.from({ length: 10 }, (_, i) => ({
      id: `p${i + 1}`, name: i === 0 ? 'zeta' : `Alpha ${i + 1}`, createdAt: days(i + 1), updatedAt: i === 0 ? days(28) : days(i + 1),
    })));
    const updated = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress&sort=updated&limit=8');
    expect(updated.status).toBe(200);
    expect(updated.body.total).toBe(10);
    expect(updated.body.items.map(({ id }) => id)).toEqual(['p1', 'p10', 'p9', 'p8', 'p7', 'p6', 'p5', 'p4']);
    const byName = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress&sort=name&limit=3');
    expect(byName.body.items.map(({ id }) => id)).toEqual(['p2', 'p3', 'p4']);
    const created = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress&limit=2');
    expect(created.body.items.map(({ id }) => id)).toEqual(['p10', 'p9']);
    expect((await request(app).get('/api/music-video?summary=1&sort=bogus')).status).toBe(400);
  });

  it('classifies stale render evidence before pagination, preserving legacy completed projects', async () => {
    const rendered = { status: 'complete', renderHistoryId: 'render-example', uploadedAudioFilename: 'original.wav', scenes: [] };
    const renderDependencies = captureMusicVideoEvidence(rendered);
    const stale = { ...rendered, id: 'stale', uploadedAudioFilename: 'new.wav', renderDependencies, createdAt: '2026-03-01' };
    svc.listProjects.mockResolvedValue([
      stale, { ...rendered, id: 'legacy', createdAt: '2026-02-01' }, { id: 'draft', createdAt: '2026-01-01' },
    ]);
    const progress = await request(app).get('/api/music-video?summary=1&statusFilter=in-progress&limit=1');
    expect(progress.body).toMatchObject({ total: 2, nextCursor: '1', items: [{ id: 'stale', isCompleted: false }] });
    const completed = await request(app).get('/api/music-video?summary=1&statusFilter=completed');
    expect(completed.body).toMatchObject({ total: 1, items: [{ id: 'legacy', isCompleted: true }] });
  });

  it('looks up catalog completion by deduplicated ingredient IDs and rejects an empty lookup', async () => {
    svc.listProjectCompletion.mockResolvedValueOnce([{ id: 'mv-linked', name: 'Linked', isCompleted: true }]);
    const response = await request(app).get('/api/music-video/catalog-completion?ingredientId=cat-linked&ingredientId=cat-linked');
    expect(response.body).toEqual([{ id: 'mv-linked', name: 'Linked', isCompleted: true }]);
    expect(svc.listProjectCompletion).toHaveBeenCalledWith({ ingredientIds: ['cat-linked'] });
    expect((await request(app).get('/api/music-video/catalog-completion')).status).toBe(400);
  });

  it('searches names across every project before paging, combined with the status filter', async () => {
    svc.listProjects.mockResolvedValue([
      { id: 'a', name: 'Alpha Night', status: 'complete', createdAt: '2026-05-01' },
      { id: 'b', name: 'Beta', createdAt: '2026-04-01' },
      { id: 'c', name: 'night drive', createdAt: '2026-03-01' },
      { id: 'd', name: 'Gamma', createdAt: '2026-02-01' },
      { id: 'e', name: 'Late NIGHT owl', createdAt: '2026-01-01' },
    ]);
    const first = await request(app).get('/api/music-video?summary=1&limit=1&q=%20night%20');
    expect(first.body).toMatchObject({ total: 3, nextCursor: '1', items: [{ id: 'a' }] });
    const last = await request(app).get('/api/music-video?summary=1&limit=1&q=night&cursor=2');
    expect(last.body).toMatchObject({ total: 3, nextCursor: null, items: [{ id: 'e' }] });
    const combined = await request(app).get('/api/music-video?summary=1&q=night&statusFilter=in-progress');
    expect(combined.body.items.map((item) => item.id)).toEqual(['c', 'e']);
    const none = await request(app).get('/api/music-video?summary=1&q=zzz');
    expect(none.body).toMatchObject({ total: 0, items: [], nextCursor: null });
    expect((await request(app).get(`/api/music-video?summary=1&q=${'x'.repeat(201)}`)).status).toBe(400);
  });

  it('presents only the requested summary page, including cursor precedence and an empty page', async () => {
    const readOffPage = vi.fn(() => { throw new Error('Off-page detail was inspected'); });
    const older = { id: 'older', createdAt: '2026-01-01', get scenes() { return readOffPage(); } };
    const newer = { id: 'newer', createdAt: '2026-02-01', scenes: [] };
    svc.listProjects.mockResolvedValue([older, newer]);

    const first = await request(app).get('/api/music-video?summary=1&limit=1&offset=1&cursor=0');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ total: 2, offset: 0, nextCursor: '1', items: [{ id: 'newer' }] });
    const empty = await request(app).get('/api/music-video?summary=1&limit=1&cursor=2');
    expect(empty.body).toMatchObject({ total: 2, offset: 2, nextCursor: null, items: [] });
    expect(readOffPage).not.toHaveBeenCalled();
  });

  it('advances past a page whose project was deleted between selection and hydration', async () => {
    svc.listProjectCardHeaders.mockResolvedValueOnce([{ id: 'deleted' }, { id: 'live' }]);
    svc.getProjectSummariesByIds.mockResolvedValueOnce([]);
    const response = await request(app).get('/api/music-video?summary=1&limit=1');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ items: [], total: 2, offset: 0, nextCursor: '1' });
  });

  it('GET /:id?view=card answers that project\'s list card without reading the record, and 404s once deleted', async () => {
    svc.listProjects.mockResolvedValue([
      { id: 'mv-1', name: 'A', scenes: [{ sceneId: 's1' }] },
      { id: 'mv-2', name: 'B', status: 'complete', scenes: [] },
    ]);
    const listed = (await request(app).get('/api/music-video')).body.find(project => project.id === 'mv-2');
    const card = await request(app).get('/api/music-video/mv-2?view=card');
    expect(card.status).toBe(200);
    expect(card.body).toEqual(listed);
    expect(svc.getProject).not.toHaveBeenCalled();

    // A deleted project has no header, as the store leaves it out.
    svc.listProjects.mockResolvedValue([]);
    const gone = await request(app).get('/api/music-video/mv-2?view=card');
    expect(gone.status).toBe(404);
    expect(gone.body.code).toBe('NOT_FOUND');
  });

  it('GET /:id 404s when missing', async () => {
    svc.getProject.mockResolvedValue(null);
    const r = await request(app).get('/api/music-video/mv-x');
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('NOT_FOUND');
  });

  it('POST / creates after Zod validation', async () => {
    const r = await request(app).post('/api/music-video').send({ name: 'New', mode: 'director' });
    expect(r.status).toBe(201);
    expect(r.body.name).toBe('New');
  });

  it('POST / rejects an invalid body (unknown mode)', async () => {
    const r = await request(app).post('/api/music-video').send({ name: 'New', mode: 'wat' });
    expect(r.status).toBe(400);
    expect(svc.createProject).not.toHaveBeenCalled();
  });

  it('POST / rejects a missing name', async () => {
    const r = await request(app).post('/api/music-video').send({ mode: 'director' });
    expect(r.status).toBe(400);
  });

  it('POST /:id/clone creates the next version and accepts an optional name', async () => {
    const r = await request(app).post('/api/music-video/mv-1/clone')
      .send({ name: 'Director Cut', includeGeneratedMedia: true });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: 'mv-clone', name: 'Director Cut', version: 2, parentProjectId: 'mv-1' });
    expect(svc.cloneProject).toHaveBeenCalledWith('mv-1', {
      name: 'Director Cut',
      includeGeneratedMedia: true,
    });
  });

  it('POST /:id/clone accepts an explicit video-generation variant', async () => {
    const r = await request(app).post('/api/music-video/mv-1/clone').send({ variant: 'video-generation' });
    expect(r.status).toBe(201);
    expect(svc.cloneProject).toHaveBeenCalledWith('mv-1', { variant: 'video-generation' });
  });

  it('POST /:id/clone rejects unsupported options', async () => {
    const r = await request(app).post('/api/music-video/mv-1/clone').send({ copyFinalRender: true });
    expect(r.status).toBe(400);
    expect(svc.cloneProject).not.toHaveBeenCalled();
  });

  it('PATCH /:id validates an image-free production bible and bounds its subjects', async () => {
    const concept = { universeId: 'u1', universeStyle: 'Ink silhouettes', moodBoardStyle: 'Watercolor', subjects: [
      { id: 'lead', kind: 'character', role: 'protagonist', name: 'Example singer', description: 'Silver coat' },
      { id: 'place', kind: 'place', name: 'Example stage' },
    ] };
    const saved = await request(app).patch('/api/music-video/mv-1').send({ concept });
    expect(saved.status).toBe(200);
    expect(saved.body.concept).toEqual(concept);
    const rejected = await request(app).patch('/api/music-video/mv-1').send({ concept: { subjects: Array(MUSIC_VIDEO_MAX_SUBJECTS + 1).fill(concept.subjects[0]) } });
    expect(rejected.status).toBe(400);
    const invalidKind = await request(app).patch('/api/music-video/mv-1').send({ concept: { subjects: [{ ...concept.subjects[0], kind: 'unknown' }] } });
    expect(invalidKind.status).toBe(400);
  });

  // Catches the Previz skip mark being refused by the strict schema or accepting a non-date.
  it('PATCH /:id records and clears the previz skip mark, and refuses a non-date', async () => {
    const skipped = await request(app).patch('/api/music-video/mv-1').send({ previzSkippedAt: '2026-12-11T05:00:00.000Z' });
    expect(skipped.status).toBe(200);
    expect(skipped.body.previzSkippedAt).toBe('2026-12-11T05:00:00.000Z');
    const undone = await request(app).patch('/api/music-video/mv-1').send({ previzSkippedAt: null });
    expect(undone.status).toBe(200);
    expect(undone.body.previzSkippedAt).toBeNull();
    const invalid = await request(app).patch('/api/music-video/mv-1').send({ previzSkippedAt: 'yesterday' });
    expect(invalid.status).toBe(400);
  });

  it('PATCH /:id updates', async () => {
    const r = await request(app).patch('/api/music-video/mv-1').send({ name: 'Renamed' });
    expect(r.status).toBe(200);
    expect(r.body.name).toBe('Renamed');
  });

  describe('PATCH /:id renderHistoryId validation (#15734)', () => {
    it('refuses an unknown renderHistoryId with 422 MUSIC_VIDEO_RENDER_NOT_FOUND and leaves stored project unchanged', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: null });
      resolveRenderVideoFile.mockResolvedValueOnce(null);

      const r = await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: 'not-a-render' });
      expect(r.status).toBe(422);
      expect(r.body.error).toBe("That render is not in this machine's video history.");
      expect(r.body.code).toBe('MUSIC_VIDEO_RENDER_NOT_FOUND');
      expect(svc.updateProject).not.toHaveBeenCalled();
    });

    it('refuses a renderHistoryId whose history entry has a missing file with 422 and leaves stored project unchanged', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: null });
      resolveRenderVideoFile.mockResolvedValueOnce(null);

      const r = await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: 'missing-file-id' });
      expect(r.status).toBe(422);
      expect(r.body.error).toBe("That render is not in this machine's video history.");
      expect(r.body.code).toBe('MUSIC_VIDEO_RENDER_NOT_FOUND');
      expect(svc.updateProject).not.toHaveBeenCalled();
    });

    it('accepts a renderHistoryId whose file exists and updates the project', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: null });
      resolveRenderVideoFile.mockResolvedValueOnce({ entry: { id: 'valid-id', filename: 'valid.mp4' }, path: '/videos/valid.mp4' });

      const r = await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: 'valid-id' });
      expect(r.status).toBe(200);
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { renderHistoryId: 'valid-id', renderDependencies: null });
      expect(associateAdoptedFinal).toHaveBeenCalledWith('mv-1', 'valid-id');
    });

    it('swaps in the render evidence recorded with the chosen final so staleness is judged against it', async () => {
      const evidence = { version: 1, references: [{ role: 'song', revision: 'older-song' }] };
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: 'newer-id', renderDependencies: { version: 1, references: [] } });
      resolveRenderVideoFile.mockResolvedValueOnce({ entry: { id: 'older-id', filename: 'older.mp4', musicVideoProjectId: 'mv-1', musicVideoRenderDependencies: evidence }, path: '/videos/older.mp4' });

      const r = await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: 'older-id' });
      expect(r.status).toBe(200);
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { renderHistoryId: 'older-id', renderDependencies: evidence });
    });

    it('does not adopt evidence recorded for another project', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: 'newer-id' });
      resolveRenderVideoFile.mockResolvedValueOnce({ entry: { id: 'x', filename: 'x.mp4', musicVideoProjectId: 'other', musicVideoRenderDependencies: { version: 1 } }, path: '/videos/x.mp4' });

      await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: 'x' });
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { renderHistoryId: 'x', renderDependencies: null });
    });

    it('accepts renderHistoryId: null and clears the field', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: 'old-id' });

      const r = await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: null });
      expect(r.status).toBe(200);
      expect(resolveRenderVideoFile).not.toHaveBeenCalled();
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { renderHistoryId: null });
    });

    it('accepts a patch that repeats the stored renderHistoryId even if its file is now missing', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'A', renderHistoryId: 'existing-id' });

      const r = await request(app).patch('/api/music-video/mv-1').send({ renderHistoryId: 'existing-id', name: 'New Name' });
      expect(r.status).toBe(200);
      expect(resolveRenderVideoFile).not.toHaveBeenCalled();
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { renderHistoryId: 'existing-id', name: 'New Name' });
    });

  });

  it('PATCH /:id accepts bounded project video-renderer settings', async () => {
    const videoSettings = {
      backend: 'local',
      modelId: 'ltx23_dgrauet_q4',
      grokDuration: 10,
      generationMode: 'audioReactive',
      audioReactiveLora: 'audio-reactive.safetensors',
      audioReactiveScale: 1.2,
    };
    const r = await request(app).patch('/api/music-video/mv-1').send({ videoSettings });
    expect(r.status).toBe(200);
    expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { videoSettings });
  });

  it('PATCH /:id accepts the fal.ai video backend with a bounded clip duration, model and resolutions (#8968)', async () => {
    const videoSettings = {
      backend: 'fal', falDuration: 6, falModelId: 'minimax/h3-max/image-to-video', falResolution: '1080P', falLipSyncResolution: '2K',
    };
    const r = await request(app).patch('/api/music-video/mv-1').send({ videoSettings });
    expect(r.status).toBe(200);
    expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { videoSettings });
  });

  it('PATCH /:id rejects an out-of-range fal.ai clip duration or a lip-sync resolution fal does not offer', async () => {
    for (const videoSettings of [{ backend: 'fal', falDuration: 90 }, { backend: 'fal', falLipSyncResolution: '720p' }]) {
      const r = await request(app).patch('/api/music-video/mv-1').send({ videoSettings });
      expect(r.status).toBe(400);
    }
    expect(svc.updateProject).not.toHaveBeenCalled();
  });

  it('PATCH /:id/scenes/:sceneId sets a scene to a performance shot and rejects an unknown shot mode (#8977)', async () => {
    const ok = await request(app).patch('/api/music-video/mv-1/scenes/mvs-1').send({ shotMode: 'performance' });
    expect(ok.status).toBe(200);
    expect(svc.updateScene).toHaveBeenCalledWith('mv-1', 'mvs-1', { shotMode: 'performance' });
    const bad = await request(app).patch('/api/music-video/mv-1/scenes/mvs-1').send({ shotMode: 'karaoke' });
    expect(bad.status).toBe(400);
    expect(svc.updateScene).toHaveBeenCalledTimes(1);
  });

  it('PATCH /:id accepts null to clear the project video-backend pin', async () => {
    const videoSettings = { backend: null };
    const r = await request(app).patch('/api/music-video/mv-1').send({ videoSettings });
    expect(r.status).toBe(200);
    expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { videoSettings });
  });

  it('PATCH /:id rejects invalid video-renderer settings', async () => {
    const r = await request(app).patch('/api/music-video/mv-1')
      .send({ videoSettings: { backend: 'cloud-surprise', grokDuration: 9 } });
    expect(r.status).toBe(400);
    expect(svc.updateProject).not.toHaveBeenCalled();
  });

  it('PATCH /:id rejects an out-of-range pacing ceiling or an oversized lyric line', async () => {
    const pacing = await request(app).patch('/api/music-video/mv-1').send({ pacing: { maxShotSec: 0 } });
    expect(pacing.status).toBe(400);
    const cue = await request(app).patch('/api/music-video/mv-1')
      .send({ lyricCues: [{ text: 'x'.repeat(501), startSec: 1 }] });
    expect(cue.status).toBe(400);
    expect(svc.updateProject).not.toHaveBeenCalled();
  });

  it('PATCH /:id accepts a composition manifest and refuses an unknown motion template (#8984)', async () => {
    const bad = await request(app).patch('/api/music-video/mv-1')
      .send({ composition: { mode: 'composed', textCues: [{ text: 'hi', startSec: 1, endSec: 2, template: 'explode' }] } });
    expect(bad.status).toBe(400);
    expect(svc.updateProject).not.toHaveBeenCalled();
    const composition = { mode: 'composed', textCues: [{ text: 'hi', startSec: 1, endSec: 2, template: 'pop', placement: 'upper' }], posterSec: 1.5 };
    const ok = await request(app).patch('/api/music-video/mv-1').send({ composition });
    expect(ok.status).toBe(200);
    expect(svc.updateProject).toHaveBeenCalledWith('mv-1', { composition });
  });

  it('PATCH /:id takes an explicit sound-design bed, refuses a bed louder than the song, and clears it with null (#8988)', async () => {
    const loud = await request(app).patch('/api/music-video/mv-1').send({ soundBed: { trackId: 'trk-rain', volume: 1.5 } });
    expect(loud.status).toBe(400);
    expect(svc.updateProject).not.toHaveBeenCalled();
    const ok = await request(app).patch('/api/music-video/mv-1').send({ soundBed: { trackId: 'trk-rain', volume: 0.25 } });
    expect(ok.status).toBe(200);
    const cleared = await request(app).patch('/api/music-video/mv-1').send({ soundBed: null });
    expect(cleared.status).toBe(200);
    expect(svc.updateProject).toHaveBeenLastCalledWith('mv-1', { soundBed: null });
  });

  describe('POST /:id/lyrics/import (#8964)', () => {
    it('replaces the cue list with the parsed LRC and reports the detected format', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', lyricCues: [{ id: 'lc-old', text: 'old', startSec: 1, endSec: 2 }] });
      const r = await request(app).post('/api/music-video/mv-1/lyrics/import')
        .send({ text: '[00:01.00]one\n[00:03.00]two' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ imported: 2, format: 'lrc' });
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', {
        lyricCues: [{ text: 'one', startSec: 1, endSec: 3 }, { text: 'two', startSec: 3, endSec: null }],
        lyricMarkers: [],
      });
    });

    it('appends plain lines after the existing cues, anchoring the sheet\'s markers after them', async () => {
      const existing = { id: 'lc-old', text: 'old', startSec: 1, endSec: 2 };
      const marker = { type: 'section', label: 'Verse 1', kind: 'verse', line: 0 };
      svc.getProject.mockResolvedValue({ id: 'mv-1', lyricCues: [existing], lyricMarkers: [marker] });
      const r = await request(app).post('/api/music-video/mv-1/lyrics/import')
        .send({ text: '[Chorus]\nnew line\n[Shouts]', mode: 'append' });
      expect(r.status).toBe(200);
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', {
        lyricCues: [existing, { text: 'new line', startSec: null, endSec: null }],
        lyricMarkers: [
          marker,
          { type: 'section', label: 'Chorus', kind: 'chorus', line: 1 },
          { type: 'direction', label: 'Shouts', kind: 'shouted', line: 2 },
        ],
      });
    });

    it('422s when the text holds no lyric lines, and 404s for a missing project', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', lyricCues: [] });
      const empty = await request(app).post('/api/music-video/mv-1/lyrics/import').send({ text: '[Chorus]\n\n' });
      expect(empty.status).toBe(422);
      svc.getProject.mockResolvedValue(null);
      const missing = await request(app).post('/api/music-video/mv-x/lyrics/import').send({ text: 'a' });
      expect(missing.status).toBe(404);
      expect(svc.updateProject).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/lyrics/import-track', () => {
    const SHEET = '[Verse 1]\nWalking home\n[Spoken, close]\nunder neon\n[Chorus]\nHold on';

    it('replaces the lines with the linked track\'s sheet, keeping its headers and directions as markers', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1', lyricCues: [{ id: 'lc-old', text: 'old' }] });
      getTrack.mockResolvedValue({ id: 't1', lyrics: SHEET });
      const r = await request(app).post('/api/music-video/mv-1/lyrics/import-track').send({});
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ imported: 3, markers: 3, skipped: null });
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', {
        lyricCues: [
          { text: 'Walking home', startSec: null, endSec: null },
          { text: 'under neon', startSec: null, endSec: null },
          { text: 'Hold on', startSec: null, endSec: null },
        ],
        lyricMarkers: [
          { type: 'section', label: 'Verse 1', kind: 'verse', line: 0 },
          { type: 'direction', label: 'Spoken, close', kind: 'spoken', line: 1 },
          { type: 'section', label: 'Chorus', kind: 'chorus', line: 2 },
        ],
      });
    });

    it('if-empty never replaces lines the project already has, and skips a track with no lyrics', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1', lyricCues: [{ id: 'lc-1', text: 'mine' }] });
      getTrack.mockResolvedValue({ id: 't1', lyrics: SHEET });
      const kept = await request(app).post('/api/music-video/mv-1/lyrics/import-track').send({ mode: 'if-empty' });
      expect(kept.status).toBe(200);
      expect(kept.body).toMatchObject({ imported: 0, skipped: 'has-lyrics' });

      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1', lyricCues: [] });
      getTrack.mockResolvedValue({ id: 't1', lyrics: '' });
      const none = await request(app).post('/api/music-video/mv-1/lyrics/import-track').send({ mode: 'if-empty' });
      expect(none.body).toMatchObject({ imported: 0, skipped: 'no-track-lyrics' });
      const explicit = await request(app).post('/api/music-video/mv-1/lyrics/import-track').send({});
      expect(explicit.status).toBe(422);
      expect(explicit.body.code).toBe('NO_TRACK_LYRICS');
      expect(svc.updateProject).not.toHaveBeenCalled();
    });
  });

  describe('lyric verification jobs', () => {
    it('reuses a running job, excludes alignment and accepts cancellation', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', lyricCues: [{ id: 'c', text: 'line' }] });
      let finish;
      verifyLyricSheet.mockImplementationOnce((_project, _stem, options) => new Promise(resolve => {
        finish = () => resolve({ extraPhrases: [], unsungCues: [] });
        options.signal.addEventListener('abort', finish);
      }));
      const first = await request(app).post('/api/music-video/mv-1/lyrics/verify').send({});
      expect(first.status).toBe(202);
      const second = await request(app).post('/api/music-video/mv-1/lyrics/verify').send({});
      expect(second.body).toEqual({ jobId: first.body.jobId, reused: true });
      const align = await request(app).post('/api/music-video/mv-1/lyrics/align').send({});
      expect(align.status).toBe(409);
      expect(align.body).toMatchObject({ code: 'LYRIC_ALIGN_BUSY', context: { jobId: first.body.jobId } });
      expect((await request(app).post(`/api/music-video/lyrics/verify/${first.body.jobId}/cancel`)).body).toEqual({ ok: true });
      await vi.waitFor(() => expect(verifyLyricSheet).toHaveBeenCalledOnce());
      finish();
    });
    it('returns precondition failures before creating a job and validates the body', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1' });
      for (const code of ['LYRIC_VERIFY_NEEDS_STEM', 'LYRIC_VERIFY_NEEDS_TIMING']) {
        verifyPrerequisites.mockRejectedValueOnce(new ServerError('missing', { status: 409, code }));
        const response = await request(app).post('/api/music-video/mv-1/lyrics/verify').send({});
        expect(response.status).toBe(409);
        expect(response.body.code).toBe(code);
      }
      expect((await request(app).post('/api/music-video/mv-1/lyrics/verify').send({ extra: true })).status).toBe(400);
      expect(verifyLyricSheet).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/lyrics/align (#9074)', () => {
    const alignable = { id: 'mv-1', lyricCues: [{ id: 'lc-1', text: 'walking home' }] };

    // Hold the mocked alignment open so the job stays "running" for the test.
    const holdAlignment = () => {
      let release;
      alignProjectLyrics.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ id: 'mv-1', lyricCues: [] }); }));
      return () => release();
    };

    it('starts a job only when the route is called, and a second click reuses it (#10155)', async () => {
      svc.getProject.mockResolvedValue(alignable);
      expect(alignProjectLyrics).not.toHaveBeenCalled();
      const release = holdAlignment();
      const first = await request(app).post('/api/music-video/mv-1/lyrics/align').send({ separateVocals: true });
      expect(first.status).toBe(202);
      expect(first.body.jobId).toEqual(expect.any(String));
      expect(first.body.reused).toBeUndefined();
      const second = await request(app).post('/api/music-video/mv-1/lyrics/align').send({ cueId: 'lc-1' });
      expect(second.status).toBe(202);
      expect(second.body).toEqual({ jobId: first.body.jobId, reused: true });
      expect(alignProjectLyrics).toHaveBeenCalledTimes(1);
      expect(alignProjectLyrics).toHaveBeenCalledWith('mv-1', expect.objectContaining({ cueId: null, separateVocals: true }));
      const active = await request(app).get('/api/music-video/mv-1/active-jobs');
      expect(active.body).toEqual({ alignment: first.body.jobId, separation: null, midi: null });
      release();
      await vi.waitFor(async () => {
        expect((await request(app).get('/api/music-video/mv-1/active-jobs')).body.alignment).toBeNull();
      });
    });

    it('fails before a job exists when the project or its lyrics are missing', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', lyricCues: [] });
      const none = await request(app).post('/api/music-video/mv-1/lyrics/align').send({});
      expect(none.status).toBe(400);
      expect(none.body.code).toBe('NO_LYRICS');
      svc.getProject.mockResolvedValue(alignable);
      const gone = await request(app).post('/api/music-video/mv-1/lyrics/align').send({ cueId: 'lc-gone' });
      expect(gone.status).toBe(404);
      expect(alignProjectLyrics).not.toHaveBeenCalled();
    });

    it('cancels a running job and 404s the stream of an unknown one', async () => {
      svc.getProject.mockResolvedValue(alignable);
      let isCancelled;
      alignProjectLyrics.mockImplementationOnce((_id, opts) => new Promise((_resolve, reject) => {
        isCancelled = opts.isCancelled;
        const timer = setInterval(() => {
          if (opts.isCancelled()) { clearInterval(timer); reject(Object.assign(new Error('cancelled'), { canceled: true })); }
        }, 5);
      }));
      const { body: { jobId } } = await request(app).post('/api/music-video/mv-1/lyrics/align').send({});
      expect(isCancelled()).toBe(false);
      const cancel = await request(app).post(`/api/music-video/lyrics/align/${jobId}/cancel`);
      expect(cancel.body).toEqual({ ok: true });
      await vi.waitFor(async () => {
        expect((await request(app).get('/api/music-video/mv-1/active-jobs')).body.alignment).toBeNull();
      });
      expect((await request(app).get('/api/music-video/lyrics/align/nope/events')).status).toBe(404);
    });

    it('rejects an unknown body and a cue id the schema cannot store', async () => {
      const extra = await request(app).post('/api/music-video/mv-1/lyrics/align').send({ force: true });
      expect(extra.status).toBe(400);
      const blank = await request(app).post('/api/music-video/mv-1/lyrics/align').send({ cueId: '' });
      expect(blank.status).toBe(400);
      expect(alignProjectLyrics).not.toHaveBeenCalled();
    });

    it('accepts a lyric cue with word timings and a cue that has none', async () => {
      const words = [
        { w: 'walking', startSec: 0.2, endSec: 0.6, conf: 'matched' },
        { w: 'home', startSec: 0.6, endSec: 1, conf: 'interpolated' },
      ];
      const timed = await request(app).patch('/api/music-video/mv-1').send({
        lyricCues: [{ id: 'lc-1', text: 'walking home', startSec: 0.2, endSec: 1, words }],
      });
      expect(timed.status).toBe(200);
      expect(svc.updateProject).toHaveBeenCalledWith('mv-1', expect.objectContaining({
        lyricCues: [expect.objectContaining({ words })],
      }));
      const legacy = await request(app).patch('/api/music-video/mv-1').send({
        lyricCues: [{ text: 'walking home', startSec: null, endSec: null }],
      });
      expect(legacy.status).toBe(200);
      const bad = await request(app).patch('/api/music-video/mv-1').send({
        lyricCues: [{ text: 'walking home', words: [{ w: 'walking', startSec: 1, endSec: 0.2, conf: 'guessed' }] }],
      });
      expect(bad.status).toBe(400);
    });
  });

  it('DELETE /:id soft-deletes', async () => {
    const r = await request(app).delete('/api/music-video/mv-1');
    expect(r.status).toBe(200);
    expect(svc.deleteProject).toHaveBeenCalledWith('mv-1', { requireArchived: true });
  });

  describe('POST /:id/analyze', () => {
    it('400s when the project has no audio source', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: null, uploadedAudioFilename: null });
      const r = await request(app).post('/api/music-video/mv-1/analyze');
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('NO_AUDIO');
    });

    it('404s when the linked track is missing', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't-gone' });
      getTrack.mockResolvedValue(null);
      const r = await request(app).post('/api/music-video/mv-1/analyze');
      expect(r.status).toBe(404);
    });

    it('400s on a path-traversal audio filename', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', uploadedAudioFilename: '../../etc/passwd' });
      const r = await request(app).post('/api/music-video/mv-1/analyze');
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
    });

    it('422s when the analyzer cannot decode', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1' });
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      analyzeAudioFile.mockResolvedValue(null);
      const r = await request(app).post('/api/music-video/mv-1/analyze');
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('ANALYZE_FAILED');
    });

    it('caches the analysis and returns the updated project', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1' });
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      const analysis = { bpm: 120, beats: [0], downbeats: [0], sections: [], durationSec: 5 };
      analyzeAudioFile.mockResolvedValue(analysis);
      const r = await request(app).post('/api/music-video/mv-1/analyze');
      expect(r.status).toBe(200);
      expect(r.body.audioAnalysis).toEqual(analysis);
      expect(svc.setProjectAnalysis).toHaveBeenCalledWith('mv-1', analysis, { id: 'mv-1', trackId: 't1' });
    });
  });

  describe('PATCH /:id/analyze/sections', () => {
    it('400s on an empty section list and passes a valid list to the store', async () => {
      const bad = await request(app).patch('/api/music-video/mv-1/analyze/sections').send({ sections: [] });
      expect(bad.status).toBe(400);
      const sections = [{ label: 'Verse', startSec: 0, endSec: 10 }, { label: 'Chorus', startSec: 10, endSec: 20 }];
      const ok = await request(app).patch('/api/music-video/mv-1/analyze/sections').send({ sections });
      expect(ok.status).toBe(200);
      expect(svc.setProjectSections).toHaveBeenCalledWith('mv-1', sections);
    });
  });

  describe('POST /:id/analyze/manual', () => {
    it('400s on an out-of-range BPM', async () => {
      const r = await request(app).post('/api/music-video/mv-1/analyze/manual').send({ bpm: 400 });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
    });

    it('400s when the project has no audio source', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: null, uploadedAudioFilename: null });
      const r = await request(app).post('/api/music-video/mv-1/analyze/manual').send({ bpm: 120 });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('NO_AUDIO');
    });

    it('422s when the decoder cannot decode', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1' });
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      analyzeAudioFileManual.mockResolvedValue(null);
      const r = await request(app).post('/api/music-video/mv-1/analyze/manual').send({ bpm: 120 });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('ANALYZE_FAILED');
    });

    it('caches the manual analysis, passing bpm/offsetSec through to the builder', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: 't1' });
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      const analysis = { bpm: 128, beats: [0.25], downbeats: [0.25], sections: [], durationSec: 5 };
      analyzeAudioFileManual.mockResolvedValue(analysis);
      const r = await request(app).post('/api/music-video/mv-1/analyze/manual').send({ bpm: 128, offsetSec: 0.25 });
      expect(r.status).toBe(200);
      expect(r.body.audioAnalysis).toEqual(analysis);
      expect(analyzeAudioFileManual).toHaveBeenCalledWith(expect.stringContaining('song.wav'), { bpm: 128, offsetSec: 0.25 });
      expect(svc.setProjectAnalysis).toHaveBeenCalledWith('mv-1', analysis, { id: 'mv-1', trackId: 't1' });
    });

    it('skips the ffmpeg decode and reuses cached sections/durationSec when a prior analysis exists', async () => {
      const cachedSections = [{ label: 'Section 1', startSec: 0, endSec: 20, energy: 1 }];
      svc.getProject.mockResolvedValue({
        id: 'mv-1',
        trackId: 't1',
        audioAnalysis: { bpm: null, beats: [], downbeats: [], sections: cachedSections, durationSec: 20 },
      });
      const r = await request(app).post('/api/music-video/mv-1/analyze/manual').send({ bpm: 100, offsetSec: 0.5 });
      expect(r.status).toBe(200);
      expect(analyzeAudioFileManual).not.toHaveBeenCalled();
      expect(getTrack).not.toHaveBeenCalled(); // never needed to resolve the audio path
      expect(r.body.audioAnalysis.sections).toEqual(cachedSections);
      expect(r.body.audioAnalysis.durationSec).toBe(20);
      expect(r.body.audioAnalysis.bpm).toBe(100);
      expect(r.body.audioAnalysis.beats[0]).toBeCloseTo(0.5, 3);

    });
  });

  describe('POST /:id/transcribe-midi', () => {
    it('202s with the jobId, resolving the project audio like analyze', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', name: 'Neon', trackId: 't1' });
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      const r = await request(app).post('/api/music-video/mv-1/transcribe-midi').send({ model: 'small' });
      expect(r.status).toBe(202);
      expect(r.body.jobId).toBe('midi-job-1');
      const call = midiSvc.startMidiTranscription.mock.calls[0][0];
      expect(call.audioPath).toMatch(/song\.wav$/);
      expect(call.model).toBe('small');
      expect(call.outputName).toBe('Neon-midi');
      // Lands in the music dir (not uploads) so the peer-sync asset manifest
      // federates the .mid with the project's other audio.
      expect(call.destDir).toMatch(/music$/);
      expect(typeof call.onComplete).toBe('function');
    });

    it('onComplete persists the pointer on the project and returns it for the SSE frame', async () => {
      const project = { id: 'mv-1', name: 'Neon', trackId: 't1', midiTranscriptionError: 'Earlier failure' };
      svc.getProject.mockResolvedValue(project);
      const write = vi.fn((transform) => transform(project));
      svc.mutateProjectRecord.mockImplementationOnce((_id, transform) => write(transform));
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      await request(app).post('/api/music-video/mv-1/transcribe-midi').send({});
      const { onComplete } = midiSvc.startMidiTranscription.mock.calls[0][0];
      const extra = await onComplete({ filename: 'neon-midi.mid', model: 'medium' });
      expect(write).toHaveReturnedWith({ project: expect.objectContaining({
        midiTranscription: expect.objectContaining({ filename: 'neon-midi.mid', model: 'medium' }),
        midiTranscriptionError: null,
      }) });
      expect(extra.midiTranscription.filename).toBe('neon-midi.mid');
    });

    it('onComplete drops a stale result when the audio source changed mid-transcription', async () => {
      svc.getProject.mockResolvedValueOnce({ id: 'mv-1', name: 'Neon', trackId: 't1', audioRevision: 1 });
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.wav' });
      await request(app).post('/api/music-video/mv-1/transcribe-midi').send({});
      const { onComplete, onFailure } = midiSvc.startMidiTranscription.mock.calls[0][0];
      const current = { id: 'mv-1', name: 'Neon', trackId: 't1', audioRevision: 3 };
      // The track was switched away and back while transcription was running.
      svc.mutateProjectRecord.mockImplementation(async (_id, transform) => transform(current));
      const extra = await onComplete({ filename: 'stale.mid', model: 'medium' });
      expect(extra.discarded).toBe(true);
      await expect(onFailure({ error: 'stale failure' })).resolves.toEqual({ project: current, discarded: true, skipPersist: true });
    });

    it('serves the project failure after the active job is gone', async () => {
      const error = 'FFmpeg could not decode the song audio.';
      let project = { id: 'mv-1', name: 'Neon', trackId: 't1' };
      svc.getProject.mockImplementation(async () => project);
      getTrack.mockResolvedValue({ id: 't1', audioFilename: 'song.m4a' });
      svc.mutateProjectRecord.mockImplementationOnce((_id, transform) => {
        const outcome = transform(project);
        project = outcome.project;
        return outcome;
      });
      const planning = () => request(app).get('/api/music-video/mv-1/midi-planning');
      expect((await planning()).body).toEqual({ facts: null, status: 'never-run', jobId: null, error: null });
      await request(app).post('/api/music-video/mv-1/transcribe-midi').send({});
      midiSvc.getActiveMidiTranscriptionJobId.mockReturnValueOnce('midi-job-1');
      expect((await planning()).body).toEqual({ facts: null, status: 'running', jobId: 'midi-job-1', error: null });
      const { onFailure } = midiSvc.startMidiTranscription.mock.calls[0][0];
      await onFailure({ code: 'MIDI_AUDIO_DECODE_FAILED', error });
      expect((await planning()).body).toEqual({ facts: null, status: 'failed', jobId: null, error });
    });

    it('404s when the project is missing', async () => {
      svc.getProject.mockResolvedValue(null);
      const r = await request(app).post('/api/music-video/mv-x/transcribe-midi').send({});
      expect(r.status).toBe(404);
      expect(midiSvc.startMidiTranscription).not.toHaveBeenCalled();
    });

    it('400s when the project has no audio source', async () => {
      svc.getProject.mockResolvedValue({ id: 'mv-1', trackId: null, uploadedAudioFilename: null });
      const r = await request(app).post('/api/music-video/mv-1/transcribe-midi').send({});
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('NO_AUDIO');
    });

    it('rejects an unknown model size', async () => {
      const r = await request(app).post('/api/music-video/mv-1/transcribe-midi').send({ model: 'xl' });
      expect(r.status).toBe(400);
      expect(midiSvc.startMidiTranscription).not.toHaveBeenCalled();
    });

    it('GET /transcribe-midi/:jobId/events 404s for an unknown job', async () => {
      midiSvc.attachMidiTranscriptionSseClient.mockReturnValueOnce(false);
      const r = await request(app).get('/api/music-video/transcribe-midi/nope/events');
      expect(r.status).toBe(404);
    });

    it('POST /transcribe-midi/:jobId/cancel forwards to the service', async () => {
      const r = await request(app).post('/api/music-video/transcribe-midi/midi-job-1/cancel');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true });
      expect(midiSvc.cancelMidiTranscription).toHaveBeenCalledWith('midi-job-1');
    });
  });

  describe('POST /:id/plan', () => {
    it('plans with default options when no body is sent', async () => {
      const r = await request(app).post('/api/music-video/mv-1/plan');
      expect(r.status).toBe(200);
      expect(planProject).toHaveBeenCalledWith('mv-1', { seedPrompts: undefined, providerId: undefined, model: undefined, mode: 'require' });
      expect(r.body.scenesAdded).toBe(1);
      expect(r.body.promptsSeeded).toBe(false);
    });

    it('forwards seedPrompts/providerId/model overrides', async () => {
      const r = await request(app).post('/api/music-video/mv-1/plan')
        .send({ seedPrompts: false, providerId: 'p1', model: 'gpt-x' });
      expect(r.status).toBe(200);
      expect(planProject).toHaveBeenCalledWith('mv-1', { seedPrompts: false, providerId: 'p1', model: 'gpt-x', mode: 'require' });
    });

    it.each(['replace', 'append'])('forwards an explicit %s mode', async (mode) => {
      const r = await request(app).post('/api/music-video/mv-1/plan').send({ mode });
      expect(r.status).toBe(200);
      expect(planProject).toHaveBeenCalledWith('mv-1', expect.objectContaining({ mode }));
    });

    it('surfaces the 409 PLAN_MODE_REQUIRED the planner raises for a non-empty board', async () => {
      const { ServerError } = await import('../lib/errorHandler.js');
      planProject.mockRejectedValueOnce(new ServerError('choose', { status: 409, code: 'PLAN_MODE_REQUIRED' }));
      const r = await request(app).post('/api/music-video/mv-1/plan');
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('PLAN_MODE_REQUIRED');
    });

    it('surfaces the 409 PLAN_FOLLOWS_STORYBOARD the planner raises for a synced video', async () => {
      const { ServerError } = await import('../lib/errorHandler.js');
      planProject.mockRejectedValueOnce(new ServerError('follows', { status: 409, code: 'PLAN_FOLLOWS_STORYBOARD' }));
      const r = await request(app).post('/api/music-video/mv-1/plan');
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('PLAN_FOLLOWS_STORYBOARD');
    });

    it('rejects an unknown mode', async () => {
      const r = await request(app).post('/api/music-video/mv-1/plan').send({ mode: 'merge' });
      expect(r.status).toBe(400);
    });

    it('rejects an unknown body field', async () => {
      const r = await request(app).post('/api/music-video/mv-1/plan').send({ bogus: true });
      expect(r.status).toBe(400);
      expect(planProject).not.toHaveBeenCalled();
    });

    it('propagates a 422 from the planner (no cached analysis)', async () => {
      planProject.mockRejectedValueOnce(new ServerError('Project has no analyzed sections to plan from — run Analyze first', { status: 422, code: 'NOT_ANALYZED' }));
      const r = await request(app).post('/api/music-video/mv-1/plan');
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('NOT_ANALYZED');
    });
  });

  describe('scene board', () => {
    it('POST /:id/scenes adds a scene', async () => {
      const r = await request(app).post('/api/music-video/mv-1/scenes').send({ prompt: 'wide shot' });
      expect(r.status).toBe(201);
      expect(r.body.prompt).toBe('wide shot');
    });

    it('POST /:id/scenes rejects endSec < startSec', async () => {
      const r = await request(app).post('/api/music-video/mv-1/scenes').send({ startSec: 9, endSec: 1 });
      expect(r.status).toBe(400);
      expect(svc.addProjectScene).not.toHaveBeenCalled();
    });

    it('PATCH /:id/scenes/:sceneId updates a scene', async () => {
      const r = await request(app).patch('/api/music-video/mv-1/scenes/mvs-1').send({ prompt: 'new' });
      expect(r.status).toBe(200);
      expect(r.body.prompt).toBe('new');
      // The saved scene stays the reply; the edit result rides beside its fields.
      expect(r.body.edit).toMatchObject({ updatedAt: 't1', sceneIds: ['mvs-1'] });
    });

    it('DELETE /:id/scenes/:sceneId removes a scene', async () => {
      const r = await request(app).delete('/api/music-video/mv-1/scenes/mvs-1');
      expect(r.status).toBe(200);
      expect(svc.deleteScene).toHaveBeenCalledWith('mv-1', 'mvs-1');
      // Only the edit result goes back, never the whole project.
      expect(Object.keys(r.body)).toEqual(['edit']);
    });

    it('POST /:id/scenes/reorder reorders', async () => {
      const r = await request(app).post('/api/music-video/mv-1/scenes/reorder').send({ sceneIds: ['b', 'a'] });
      expect(r.status).toBe(200);
      expect(r.body.edit.sceneIds).toEqual(['b', 'a']);
      expect(r.body).not.toHaveProperty('project');
    });

    it('POST /:id/scenes/vary-wipes returns only the changed wipes', async () => {
      const r = await request(app).post('/api/music-video/mv-1/scenes/vary-wipes').send({ fromSceneId: 'a', count: 4, styles: ['star', 'iris'], seed: 9 });
      expect(r.status).toBe(200);
      expect(svc.varyProjectWipes).toHaveBeenCalledWith('mv-1', { fromSceneId: 'a', count: 4, styles: ['star', 'iris'], seed: 9 });
      expect(r.body).toEqual({ scenes: [{ sceneId: 'a', wipeOut: { style: 'star' }, transitionOut: null }], updatedAt: 't1',
        edit: { updatedAt: 't1', sceneIds: ['a'], scenes: [], project: {}, removed: [] } });
    });

    it('POST /:id/scenes/vary-wipes refuses an unknown style', async () => {
      const r = await request(app).post('/api/music-video/mv-1/scenes/vary-wipes').send({ fromSceneId: 'a', count: 4, styles: ['crossfade'] });
      expect(r.status).toBe(400);
    });

    it('POST /:id/scenes/reorder rejects an empty list', async () => {
      const r = await request(app).post('/api/music-video/mv-1/scenes/reorder').send({ sceneIds: [] });
      expect(r.status).toBe(400);
    });
  });

  describe('render (#1760 Phase 2)', () => {
    it('POST /:id/render kicks off the render and returns the jobId', async () => {
      const r = await request(app).post('/api/music-video/mv-1/render').send({});
      expect(r.status).toBe(200);
      expect(renderSvc.renderMusicVideo).toHaveBeenCalledWith('mv-1', { resumable: true, startedBy: DIRECTOR_STARTED });
      expect(r.body).toEqual({ jobId: 'job-1' });
    });

    it('POST /:id/render does not collide with /:id/scenes', async () => {
      await request(app).post('/api/music-video/mv-1/render').send({});
      // The render handler ran, not the scene handler.
      expect(svc.addProjectScene).not.toHaveBeenCalled();
    });

    it('GET /:id/render reports the live job without starting a render (#9940)', async () => {
      renderSvc.getActiveRenderJobId.mockReturnValueOnce('job-live');
      const live = await request(app).get('/api/music-video/mv-1/render');
      expect(live.status).toBe(200);
      expect(live.body).toEqual({ jobId: 'job-live' });
      expect(renderSvc.getActiveRenderJobId).toHaveBeenCalledWith('mv-1');
      const idle = await request(app).get('/api/music-video/mv-1/render');
      expect(idle.body).toEqual({ jobId: null });
      // A page reload only READS — it must never kick off a render.
      expect(renderSvc.renderMusicVideo).not.toHaveBeenCalled();
    });

    it('POST /render/:jobId/cancel cancels the job', async () => {
      const r = await request(app).post('/api/music-video/render/job-1/cancel').send({});
      expect(r.status).toBe(200);
      expect(renderSvc.cancelRender).toHaveBeenCalledWith('job-1');
      expect(r.body).toEqual({ ok: true });
    });

    it('GET /render/:jobId/events 404s for an unknown job', async () => {
      renderSvc.attachRenderSseClient.mockReturnValueOnce(false);
      const r = await request(app).get('/api/music-video/render/nope/events');
      expect(r.status).toBe(404);
    });
  });

  describe('draft excerpt render (#8986)', () => {
    it('POST /:id/excerpt validates the range and dispatches to the excerpt render service', async () => {
      const r = await request(app).post('/api/music-video/mv-1/excerpt').send({ startSec: 10, endSec: 20 });
      expect(r.status).toBe(200);
      expect(excerptRenderSvc.startExcerptRender).toHaveBeenCalledWith('mv-1', { startSec: 10, endSec: 20 });
      expect(r.body).toEqual({ jobId: 'mve-job-1', excerptId: 'mve-job-1' });
    });

    it('POST /:id/excerpt rejects a non-forward range before dispatching', async () => {
      const r = await request(app).post('/api/music-video/mv-1/excerpt').send({ startSec: 20, endSec: 10 });
      expect(r.status).toBe(400);
      expect(excerptRenderSvc.startExcerptRender).not.toHaveBeenCalled();
    });

    it('POST /excerpt/:jobId/cancel cancels the job', async () => {
      const r = await request(app).post('/api/music-video/excerpt/mve-1/cancel').send({});
      expect(r.status).toBe(200);
      expect(excerptRenderSvc.cancelExcerptRender).toHaveBeenCalledWith('mve-1');
      expect(r.body).toEqual({ ok: true });
    });

    it('GET /excerpt/:jobId/events 404s for an unknown job', async () => {
      excerptRenderSvc.attachExcerptRenderSseClient.mockReturnValueOnce(false);
      const r = await request(app).get('/api/music-video/excerpt/nope/events');
      expect(r.status).toBe(404);
    });

    it('DELETE /:id/excerpt/:excerptId dispatches to the excerpt service', async () => {
      const r = await request(app).delete('/api/music-video/mv-1/excerpt/mve-1');
      expect(r.status).toBe(200);
      expect(excerptSvc.deleteExcerpt).toHaveBeenCalledWith('mv-1', 'mve-1');
    });

    it('POST /:id/excerpt/:excerptId/notes validates and adds a review note', async () => {
      const r = await request(app).post('/api/music-video/mv-1/excerpt/mve-1/notes').send({ atSec: 3, note: 'lip-sync drifts here' });
      expect(r.status).toBe(201);
      expect(excerptSvc.addReviewNote).toHaveBeenCalledWith('mv-1', 'mve-1', { atSec: 3, note: 'lip-sync drifts here' });
      expect(r.body.note).toMatchObject({ atSec: 3, note: 'lip-sync drifts here' });
    });

    it('POST /:id/excerpt/:excerptId/notes rejects a blank note', async () => {
      const r = await request(app).post('/api/music-video/mv-1/excerpt/mve-1/notes').send({ atSec: 3, note: '' });
      expect(r.status).toBe(400);
      expect(excerptSvc.addReviewNote).not.toHaveBeenCalled();
    });

    it('PATCH /:id/excerpt/:excerptId/notes/:noteId edits a note', async () => {
      const r = await request(app).patch('/api/music-video/mv-1/excerpt/mve-1/notes/mvn-1').send({ verdict: 'approved' });
      expect(r.status).toBe(200);
      expect(excerptSvc.editReviewNote).toHaveBeenCalledWith('mv-1', 'mve-1', 'mvn-1', { verdict: 'approved' });
    });

    it('PATCH /:id/excerpt/:excerptId/notes/:noteId rejects an empty patch', async () => {
      const r = await request(app).patch('/api/music-video/mv-1/excerpt/mve-1/notes/mvn-1').send({});
      expect(r.status).toBe(400);
      expect(excerptSvc.editReviewNote).not.toHaveBeenCalled();
    });

    it('DELETE /:id/excerpt/:excerptId/notes/:noteId dispatches to the excerpt service', async () => {
      const r = await request(app).delete('/api/music-video/mv-1/excerpt/mve-1/notes/mvn-1');
      expect(r.status).toBe(200);
      expect(excerptSvc.deleteReviewNote).toHaveBeenCalledWith('mv-1', 'mve-1', 'mvn-1');
    });
  });
});

it('validates a project moodboard as up to eight bounded gallery images', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/music-video', musicVideoRoutes);
  const styleReferences = Array.from({ length: 8 }, (_, i) => ({ imageId: `style-${i}.png`, caption: 'silver grain' }));
  const saved = await request(app).patch('/api/music-video/mv-1').send({ styleReferences });
  expect(saved.status).toBe(200);
  expect(saved.body.styleReferences).toEqual(styleReferences);
  for (const refs of [[...styleReferences, styleReferences[0]], [{ imageId: '../escape.png' }], [{ imageId: 'style.png', caption: 'a'.repeat(501) }]]) {
    expect((await request(app).patch('/api/music-video/mv-1').send({ styleReferences: refs })).status).toBe(400);
  }
});

describe('sharing downloads retain verified descriptor ownership', () => {
  const url = '/api/music-video/example/sharing-copy/download';
  async function fixture(run, size = 32) {
    const root = await mkdtemp(join(tmpdir(), 'sharing-http-'));
    const path = join(root, 'copy.mp4');
    await writeFile(path, Buffer.from('0123456789abcdef'.repeat(Math.ceil(size / 16)).slice(0, size)));
    const file = await open(path, 'r');
    const modifiedAt = new Date('2026-01-01T00:00:00Z');
    const copy = { filename: 'sharing.mp4', bytes: size, hash: 'a'.repeat(64) };
    const app = express();
    app.use(express.json());
    app.use('/api/music-video', musicVideoRoutes);
    sharingCopyDownload.mockResolvedValue({ file, copy, modifiedAt });
    try { await run({ app, file, path, root, etag: `"${copy.hash}"` }); }
    finally { await file.close(); await rm(root, { recursive: true, force: true }); }
  }

  it.each(['replacement', 'symlink'])('streams the verified descriptor after a %s pathname swap', async swap => fixture(async ({ app, file, path, root }) => {
    await rename(path, `${path}.old`);
    const different = join(root, 'different.mp4');
    await writeFile(different, 'replacement bytes');
    if (swap === 'symlink') await symlink(different, path);
    else await writeFile(path, 'replacement bytes');
    const response = await request(app).get(url);
    expect(response.status).toBe(200);
    expect(response.text).toBe('0123456789abcdef0123456789abcdef');
    expect(response.headers['content-disposition']).toBe('attachment; filename=sharing.mp4');
    expect(response.headers['content-type']).toContain('video/mp4');
    expect(response.headers['cache-control']).toBe('private, no-store');
    await vi.waitFor(() => expect(file.fd).toBe(-1));
  }));

  it.each([
    ['HEAD', {}, 200, ''],
    ['GET', { Range: 'bytes=2-5' }, 206, '2345'],
    ['GET', { Range: 'bytes=-4' }, 206, 'cdef'],
    ['GET', { Range: 'bytes=999-' }, 416, ''],
    ['GET', { Range: 'invalid' }, 200, '0123456789abcdef0123456789abcdef'],
    ['GET', { Range: 'bytes=0-1,4-5' }, 200, '0123456789abcdef0123456789abcdef'],
    ['GET', { Range: 'bytes=2-5', 'If-Range': '"outdated"' }, 200, '0123456789abcdef0123456789abcdef'],
    ['GET', { 'If-Match': '"outdated"' }, 412, ''],
    ['GET', { 'If-Unmodified-Since': 'Wed, 01 Jan 2025 00:00:00 GMT' }, 412, ''],
  ])('supports %s %j with status %i and closes the descriptor', async (method, headers, status, text) => fixture(async ({ app, file }) => {
    let query = method === 'HEAD' ? request(app).head(url) : request(app).get(url);
    for (const [key, value] of Object.entries(headers)) query = query.set(key, value);
    const response = await query;
    expect(response.status).toBe(status);
    expect(response.text).toBe(text);
    if (status === 206) expect(response.headers['content-range']).toMatch(/^bytes \d+-\d+\/32$/);
    if (status === 416) expect(response.headers['content-range']).toBe('bytes */32');
    await vi.waitFor(() => expect(file.fd).toBe(-1));
  }));

  it('supports conditional 304 and a current If-Range without reopening the path', async () => {
    await fixture(async ({ app, file, etag }) => {
      const response = await request(app).get(url).set('If-None-Match', etag).set('Cache-Control', 'max-age=0');
      expect(response.status).toBe(304);
      expect(response.text).toBe('');
      await vi.waitFor(() => expect(file.fd).toBe(-1));
    });
    await fixture(async ({ app, file, etag }) => {
      const response = await request(app).get(url).set('Range', 'bytes=0-3').set('If-Range', etag);
      expect(response.status).toBe(206);
      expect(response.text).toBe('0123');
      await vi.waitFor(() => expect(file.fd).toBe(-1));
    });
  });

  it('streams normally when express.json() has already consumed the request body', async () => {
    await fixture(async ({ app, file }) => {
      const server = await startLoopbackServer(app);
      try {
        const result = await new Promise((resolve, reject) => {
          const req = httpRequest(`http://127.0.0.1:${server.address().port}${url}`, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json', 'Content-Length': '0' },
          }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
            response.once('error', reject);
          });
          req.once('error', reject);
          req.end();
        });
        expect(result.status).toBe(200);
        expect(result.text).toBe('0123456789abcdef0123456789abcdef');
        await vi.waitFor(() => expect(file.fd).toBe(-1));
      } finally { server.closeAllConnections(); await closeLoopbackServer(server); }
    });
  });

  it('closes the descriptor on client disconnect and stream error', async () => {
    await fixture(async ({ app, file }) => {
      const server = await startLoopbackServer(app);
      try {
        await new Promise((resolve, reject) => {
          const req = httpRequest(`http://127.0.0.1:${server.address().port}${url}`, response => {
            response.once('data', () => { req.destroy(); response.destroy(); resolve(); });
          });
          req.once('error', reject); req.end();
        });
        await vi.waitFor(() => expect(file.fd).toBe(-1));
      } finally { server.closeAllConnections(); await closeLoopbackServer(server); }
    }, 5_000_000);
    await fixture(async ({ app, file }) => {
      vi.spyOn(file, 'createReadStream').mockImplementation(() => new Readable({ read() { this.destroy(new Error('Synthetic read failure')); } }));
      await expect(request(app).get(url)).rejects.toThrow();
      await vi.waitFor(() => expect(file.fd).toBe(-1));
    });
  });
});
