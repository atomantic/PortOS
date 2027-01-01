import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';

vi.mock('../services/universeBuilder/crud.js', () => ({ getUniverse: vi.fn(async () => ({ id: 'example-universe', name: 'Example universe' })) }));
vi.mock('../services/pipeline/series.js', () => ({ getSeries: vi.fn(async () => ({ id: 'example-series' })) }));
vi.mock('../services/catalogDB/ingredients.js', () => ({ getIngredient: vi.fn(async () => ({ id: 'example-catalog' })) }));
vi.mock('../services/tracks/index.js', () => ({ getTrack: vi.fn(async () => ({ id: 'example-music' })) }));
vi.mock('../services/voice/profiles.js', () => ({ getVoiceProfile: vi.fn(async () => ({ id: 'example-voice', inference: { checkpointPath: '/fake/private/voice' } })) }));
import { getUniverse } from '../services/universeBuilder/crud.js';
import { getSeries } from '../services/pipeline/series.js';

import { summarizeCreativeDirectorProject } from '../lib/creative/creativeDirectorProjectSummary.js';

const listStoredProjects = vi.hoisted(() => vi.fn());
vi.mock('../services/creativeDirector/projectsFile.js', async () => {
  const { summarizeCreativeDirectorProject: summarize } = await import('../lib/creative/creativeDirectorProjectSummary.js');
  return {
    listProjects: listStoredProjects,
    listProjectSummaries: async () => (await listStoredProjects()).map(summarize),
    getProjectsByIds: async ids => (await listStoredProjects()).filter(project => ids.includes(project.id)),
    getProjectSummariesByIds: async ids => (await listStoredProjects()).filter(project => ids.includes(project.id)).map(summarize),
  };
});

vi.mock('../services/creativeDirector/local.js', async importOriginal => ({
  listProjectSummaries: (await importOriginal()).listProjectSummaries,
  listProjects: vi.fn(async () => [{ id: 'cd-1', name: 'A' }]),
  listProjectPage: vi.fn(),
  getProjectsByIds: vi.fn(async () => []),
  getProject: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(async (id, patch) => ({ id, ...patch })),
  deleteProject: vi.fn(async () => ({ ok: true })),
  setTreatment: vi.fn(),
  setPlan: vi.fn(),
  updatePlanStep: vi.fn(async () => ({})),
  updateScene: vi.fn(),
}));

vi.mock('../services/creativeDirector/stopProject.js', () => ({
  stopProject: vi.fn(async (id) => ({ projectId: id, stopped: true, runs: 1, tasks: 1, agents: 1, jobs: 2 })),
}));

vi.mock('../services/creativeDirector/completionHook.js', () => ({
  startCreativeDirectorProject: vi.fn(async () => undefined),
  advanceAfterSceneSettled: vi.fn(async () => undefined),
}));

// CDO Phase 4 (#2186) — the new studio routes dynamic-import these; mock so the
// route test stays off the heavy tool graph + cos state modules.
vi.mock('../services/creativeDirector/planAdvance.js', () => ({
  advanceAfterPlanStepSettled: vi.fn(async () => undefined),
}));
vi.mock('../services/creative/toolRegistry.js', () => ({
  getAllCreativeToolMetadata: vi.fn(() => [{ id: 'universe_create', costClass: 'free', longRunning: false, destructive: false }]),
  getCommissionPlanError: vi.fn(() => null),
  getProjectBudgetStatus: vi.fn(async () => ({ withinBudget: true, exceeded: null, budgetCap: null, used: 0 })),
}));
vi.mock('../lib/domainAutonomy.js', () => ({ getCreativeAutonomyMode: vi.fn(() => 'dry-run') }));
vi.mock('../services/domainUsage.js', () => ({ getDomainBudgetStatus: vi.fn(async () => ({ withinBudget: false, exceeded: 'actions' })) }));
vi.mock('../services/cos/cosState.js', () => ({ loadState: vi.fn(async () => ({ config: {} })) }));

// Mock the auto-cast service so the route test doesn't pull the real
// catalogDB/embeddings graph; the route's job here is to validate + dispatch.
vi.mock('../services/creativeDirector/autoCast.js', () => ({
  suggestCastForBrief: vi.fn(async () => [{ ingredient: { id: 'c1', type: 'character', name: 'Mara', payload: {} }, rrfScore: 0.5, searchMethod: 'hybrid' }]),
  applyAutoCastToProject: vi.fn(async () => ({ project: { id: 'cd-1', cast: [] }, added: [], suggestions: [] })),
  toSuggestionView: (hit) => ({ ingredientId: hit.ingredient.id, name: hit.ingredient.name, type: hit.ingredient.type, score: hit.rrfScore, searchMethod: hit.searchMethod }),
}));

// Mock first-pass gen (#1818, extended by #1867) so the route test doesn't
// pull the real mediaJobQueue/catalogDB graph; the route's job is to gate +
// dispatch.
vi.mock('../services/creativeDirector/firstPassGen.js', () => ({
  enqueueFirstPassPortraits: vi.fn(async () => ({ mode: 'local', enqueued: [], skipped: [] })),
  enqueueFirstPassSceneFrames: vi.fn(async () => ({ mode: 'local', enqueued: [], skipped: [] })),
}));

// Mock first-pass music-bed gen (#1928) so the route test doesn't pull the
// real mediaJobQueue/musicGen graph; the route's job is to gate + dispatch.
vi.mock('../services/creativeDirector/firstPassMusicGen.js', () => ({
  enqueueFirstPassMusicBed: vi.fn(async () => ({ mode: 'musicgen', enqueued: false, reason: 'no-prompt' })),
}));

import * as cdService from '../services/creativeDirector/local.js';
import * as autoCast from '../services/creativeDirector/autoCast.js';
import * as hook from '../services/creativeDirector/completionHook.js';
import * as stop from '../services/creativeDirector/stopProject.js';
import * as firstPass from '../services/creativeDirector/firstPassGen.js';
import * as firstPassMusicBed from '../services/creativeDirector/firstPassMusicGen.js';
import * as creativeTools from '../services/creative/toolRegistry.js';
import { CREATIVE_DIRECTOR_IDS_BATCH_MAX } from '../lib/creative/creativeDirectorValidation.js';
vi.mock('../services/creativeDirector/videoReview.js', () => ({ reviewVideo: vi.fn(async () => ({ checkpoints: [], feedback: [] })), getVideoReview: vi.fn(async () => ({ checkpoints: [], canReview: true })) }));
import { reviewVideo } from '../services/creativeDirector/videoReview.js';
vi.mock('../services/creativeDirector/videoExecution.js', () => ({ getVideoExecutionPreview: vi.fn(async () => ({ canStart: true })), startVideoExecution: vi.fn(async () => ({ status: 'planning' })), pauseVideoExecution: vi.fn(async () => ({})) }));
const { getVideoExecutionPreview, startVideoExecution, pauseVideoExecution } = await import('../services/creativeDirector/videoExecution.js');
vi.mock('../services/creativeDirector/videoComposition.js', () => ({ startVideoComposition: vi.fn(async () => ({ status: 'rendering' })) }));
const { startVideoComposition } = await import('../services/creativeDirector/videoComposition.js');
import creativeDirectorRoutes from './creativeDirector.js';
import { filmLookPreset } from '../lib/film/filmLook.js';

describe('creativeDirector routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/creative-director', creativeDirectorRoutes);
    vi.clearAllMocks();
  });

  it('fills a composition look sent by preset name from the preset (#28422)', async () => {
    const res = await request(app).post('/api/creative-director/cd-1/composition/generate').send({
      providerId: 'example-provider', model: 'example-model', filmLook: { preset: 'vhs' }, shotLooks: { 'shot-1': { preset: 'vhs' } },
    });
    expect(res.status).toBe(202);
    const filled = filmLookPreset('vhs');
    expect(startVideoComposition).toHaveBeenCalledWith('cd-1', expect.objectContaining({ filmLook: filled, shotLooks: { 'shot-1': filled } }));
  });

  it('leaves the directive goal and plan step args out of every project read for another device (#26473)', async () => {
    // No commissionId: sync strips it, so a paired machine's copy must be covered too.
    const project = {
      id: 'cd-taste', name: 'Example', status: 'rendering',
      directive: { goal: 'Likes example-taste by Example Artist', deliverables: ['One track'], constraints: { targetAbility: 'music' } },
      plan: {
        steps: [{ stepId: 'track', toolName: 'media_enqueueAudioJob', status: 'done', args: { params: { prompt: 'example-taste' } }, result: { jobId: 'job-example' } }],
        history: [{ steps: [{ stepId: 'old', args: { note: 'Example Artist' } }] }],
      },
    };
    const secret = /example-taste|Example Artist/;
    const mount = ['/api/creative-director', creativeDirectorRoutes];
    cdService.getProject.mockResolvedValue(project);
    cdService.listProjectPage.mockResolvedValue({ items: [project], total: 1, limit: 1, offset: 0 });
    cdService.listProjects.mockResolvedValue([project]);
    cdService.getProjectsByIds.mockResolvedValue([project]);
    listStoredProjects.mockResolvedValue([project]);

    for (const path of ['?view=full', '?ids=cd-taste', '?limit=1&view=full', '?view=full&ids=cd-taste&limit=1', '/cd-taste']) {
      const { device } = await expectHostDetailsHidden(mount, path, secret);
      const card = Array.isArray(device) ? device[0] : device.items?.[0] ?? device;
      expect(card.directive, path).toEqual({ deliverables: ['One track'], constraints: { targetAbility: 'music' } });
    }
    for (const path of ['', '?ids=cd-taste&view=summary']) {
      const res = await request(app).get(`/api/creative-director${path}`);
      expect(res.status, path).toBe(200);
      expect(res.text, path).not.toMatch(secret);
      expect(res.body[0].directive, path).toBeUndefined();
    }
    const { device } = await expectHostDetailsHidden(mount, '/cd-taste', secret);
    expect(device.plan.steps).toEqual([{ stepId: 'track', toolName: 'media_enqueueAudioJob', status: 'done', result: { jobId: 'job-example' } }]);
    cdService.listProjects.mockResolvedValue([{ id: 'cd-1', name: 'A' }]);
    cdService.getProjectsByIds.mockResolvedValue([]);
  });

  it('saves voice-over on a standalone project and rejects duplicate line IDs', async () => {
    const line = { id: 'line', voice: 'piper:example', text: 'Example line', startSec: 1.25, gainDb: -2, duck: true };
    expect((await request(app).patch('/api/creative-director/cd-1').send({ voiceOverLines: [line, line] })).status).toBe(400);
    const res = await request(app).patch('/api/creative-director/cd-1').send({ voiceOverLines: [line] });
    expect(res.status).toBe(200);
    expect(res.body.voiceOverLines).toEqual([line]);
  });

  it('previews choices, validates explicit Start limits, and preserves in-flight work on Video Pause', async () => {
    cdService.getProject.mockResolvedValue({ id: 'cd-video', workspace: 'video', status: 'draft' });
    expect((await request(app).get('/api/creative-director/cd-video/execution')).body.canStart).toBe(true);
    expect(getVideoExecutionPreview).toHaveBeenCalledWith('cd-video');
    const input = { configurationRevision: 'a'.repeat(32), limits: { maxClips: 2 } };
    expect((await request(app).post('/api/creative-director/cd-video/start').send({ ...input, limits: { maxClips: 0 } })).status).toBe(400);
    expect(startVideoExecution).not.toHaveBeenCalled();
    expect((await request(app).post('/api/creative-director/cd-video/start').send(input)).status).toBe(200);
    expect(startVideoExecution).toHaveBeenCalledWith('cd-video', expect.objectContaining({ configurationRevision: input.configurationRevision, limits: expect.objectContaining({ maxClips: 2 }) }));
    await request(app).post('/api/creative-director/cd-video/pause').send({});
    expect(pauseVideoExecution).toHaveBeenCalledWith('cd-video', 'Paused by the user.');
    expect(stop.stopProject).not.toHaveBeenCalled();
  });

  it('validates review revisions and feedback before the owner mutation', async () => {
    const invalid = await request(app).post('/api/creative-director/cd-video/review').send({ action: 'feedback', stage: 'script-shot-plan', revision: 'a'.repeat(32) });
    expect(invalid.status).toBe(400);
    expect(reviewVideo).not.toHaveBeenCalled();
    const input = { action: 'feedback', stage: 'script-shot-plan', revision: 'a'.repeat(32), rating: 'up' };
    expect((await request(app).post('/api/creative-director/cd-video/review').send(input)).status).toBe(200);
    expect(reviewVideo).toHaveBeenCalledWith('cd-video', input);
  });

  it('requires the displayed shot work revision for Video evaluation callbacks', async () => {
    cdService.getProject.mockResolvedValue({ id: 'cd-video', workspace: 'video' });
    const res = await request(app).patch('/api/creative-director/cd-video/scene/example-shot').send({ status: 'accepted' });
    expect(res.status).toBe(409);
    expect(cdService.updateScene).not.toHaveBeenCalled();
  });


  describe('Video drafts', () => {
    it('checks draft and saved sources without exporting source records or rewriting revisions', async () => {
      const sources = ['universe', 'series', 'catalog', 'music', 'voice'].map(kind => ({ kind, id: `example-${kind}`, revision: 'recorded-revision' }));
      const project = { id: 'cd-video', workspace: 'video', videoDraft: { sources }, treatment: { artifact: { references: sources.map(source => ({ ...source, referenceId: `${source.kind}:${source.id}`, revision: 'older-revision' })) } } };
      cdService.getProject.mockResolvedValueOnce(project);
      const res = await request(app).get('/api/creative-director/cd-video/sources');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        draft: sources.map(source => ({ ...source, referenceId: `${source.kind}:${source.id}`, available: true, currentRevision: null, revisionChanged: null })),
        artifact: sources.map(source => ({ ...source, referenceId: `${source.kind}:${source.id}`, revision: 'older-revision', available: true, currentRevision: null, revisionChanged: null })),
      });
      expect(getUniverse).toHaveBeenCalledTimes(1);
      expect(cdService.updateProject).not.toHaveBeenCalled();
      expect(project.treatment.artifact.references[0].revision).toBe('older-revision');
    });

    it('reports deleted sources but treats failed lookups as unknown instead of missing', async () => {
      const project = { workspace: 'video', videoDraft: { sources: [{ kind: 'series', id: 'example-series' }] } };
      cdService.getProject.mockResolvedValue(project);
      getSeries.mockRejectedValueOnce(Object.assign(new Error('Missing series'), { code: 'PIPELINE_SERIES_NOT_FOUND' }));
      const missing = await request(app).get('/api/creative-director/cd-video/sources');
      expect(missing.status).toBe(200);
      expect(missing.body.draft[0].available).toBe(false);
      getSeries.mockRejectedValueOnce(new Error('Store unavailable'));
      const failed = await request(app).get('/api/creative-director/cd-video/sources');
      expect(failed.status).toBe(500);
      expect(failed.body.draft).toBeUndefined();
      cdService.getProject.mockResolvedValueOnce(null);
      expect((await request(app).get('/api/creative-director/missing/sources')).status).toBe(404);
    });

    const draft = {
      name: 'Example short', workspace: 'video', modelId: '',
      aspectRatio: '16:9', quality: 'draft', targetDurationSeconds: 60,
      videoDraft: { durationRange: { min: 60, max: 180 } },
    };

    it('creates and saves a brief without starting provider work, and rejects malformed ranges', async () => {
      cdService.createProject.mockResolvedValueOnce({ ...draft, id: 'cd-video', status: 'draft' });
      expect((await request(app).post('/api/creative-director').send(draft)).status).toBe(201);
      expect(cdService.createProject).toHaveBeenCalledWith(expect.objectContaining({
        videoDraft: expect.objectContaining({ reviewPolicy: 'review', checkpoints: ['script-shot-plan', 'references', 'rough-cut', 'final-cut'] }),
      }));
      cdService.getProject.mockResolvedValueOnce({ ...draft, id: 'cd-video', status: 'draft' });
      expect((await request(app).patch('/api/creative-director/cd-video').send({
        userStory: 'A quiet journey', videoDraft: draft.videoDraft,
      })).status).toBe(200);
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
      expect(firstPass.enqueueFirstPassPortraits).not.toHaveBeenCalled();
      expect(firstPassMusicBed.enqueueFirstPassMusicBed).not.toHaveBeenCalled();
      expect((await request(app).post('/api/creative-director').send({
        ...draft, videoDraft: { durationRange: { min: 180, max: 60 } },
      })).status).toBe(400);
      expect((await request(app).post('/api/creative-director').send({
        ...draft, workspace: undefined, videoDraft: undefined,
      })).status).toBe(400);
    });

    it('saves paused production settings without starting work and rejects edits while running', async () => {
      cdService.getProject.mockResolvedValueOnce({ ...draft, id: 'cd-video', status: 'paused' });
      expect((await request(app).patch('/api/creative-director/cd-video').send({ videoDraft: draft.videoDraft })).status).toBe(200);
      expect(cdService.updateProject).toHaveBeenCalledTimes(1);
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
      cdService.getProject.mockResolvedValueOnce({ ...draft, id: 'cd-video', status: 'rendering' });
      const blocked = await request(app).patch('/api/creative-director/cd-video').send({ videoDraft: draft.videoDraft });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/Pause Video production/);
      expect(cdService.updateProject).toHaveBeenCalledTimes(1);
    });

    it('refuses legacy execution entry points before they mutate or enqueue a Video draft', async () => {
      cdService.getProject.mockResolvedValue({ ...draft, id: 'cd-video', status: 'draft' });
      for (const [action, body] of [
        ['start', {}], ['resume', {}], ['replan', {}],
        ['directive', { goal: 'Example goal' }],
        ['auto-cast', { compose: true, generateFirstPass: true }],
        ['plan/step/example', { action: 'retry' }],
      ]) {
        const r = await request(app).post('/api/creative-director/cd-video/' + action).send(body);
        expect(r.status).toBe(['start', 'resume'].includes(action) ? 400 : 409);
        if (!['start', 'resume'].includes(action)) {
          expect(r.body.code).toBe('VIDEO_DISPATCH_UNAVAILABLE');
          expect(r.body.error).toMatch(/video execution controls/);
          expect(r.body.error).not.toMatch(/dispatch gates/);
        }
      }
      expect(cdService.updateProject).not.toHaveBeenCalled();
      expect(autoCast.applyAutoCastToProject).not.toHaveBeenCalled();
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
      cdService.getProject.mockReset();
    });
  });

  describe('stop', () => {
    it('POST /:id/stop tears down the in-flight work and reports the counts', async () => {
      cdService.getProject.mockResolvedValueOnce({ id: 'cd-1', status: 'planning' });
      const r = await request(app).post('/api/creative-director/cd-1/stop');
      expect(r.status).toBe(200);
      expect(stop.stopProject).toHaveBeenCalledWith('cd-1', { reason: 'Stopped by user' });
      expect(r.body).toMatchObject({ stopped: true, tasks: 1, jobs: 2 });
    });

    it('POST /:id/stop 404s for an unknown project', async () => {
      cdService.getProject.mockResolvedValueOnce(null);
      const r = await request(app).post('/api/creative-director/nope/stop');
      expect(r.status).toBe(404);
      expect(stop.stopProject).not.toHaveBeenCalled();
    });

    it('DELETE /:id stops BEFORE tombstoning — otherwise the orphan sweep respawns agents for a deleted project', async () => {
      const order = [];
      stop.stopProject.mockImplementationOnce(async () => { order.push('stop'); return { stopped: true }; });
      cdService.deleteProject.mockImplementationOnce(async () => { order.push('delete'); return { ok: true }; });

      const r = await request(app).delete('/api/creative-director/cd-1');

      expect(r.status).toBe(200);
      expect(order).toEqual(['stop', 'delete']);
    });
  });

  describe('GET /', () => {
    it('projects a multi-megabyte list with an explicit card allow-list while preserving full and batch reads', async () => {
      // Synthetic fixture with 29 rows and heavy JSONB fields that must never ship on summary cards.
      const projects = Array.from({ length: 29 }, (_, index) => ({
        id: `cd-${index}`,
        name: `Example project ${index}`,
        status: 'draft',
        createdAt: `2026-09-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        updatedAt: `2026-09-02T00:00:${String(index).padStart(2, '0')}.000Z`,
        aspectRatio: '16:9',
        quality: 'standard',
        modelId: 'wan-2.1',
        targetDurationSeconds: 60,
        treatment: index ? {
          brief: 't'.repeat(100_000),
          scenes: [{ status: 'accepted', renderedJobId: 'example-job', order: 2 }, { status: 'pending' }],
        } : null,
        plan: { outline: 'p'.repeat(2_550) },
        runs: [{ context: 'r'.repeat(1_100) }],
        directive: { brief: 'd'.repeat(3_380) },
        videoDraft: { durationRange: { min: 30, max: 60 }, sources: [{ kind: 'universe', id: 'u-1' }] },
        videoReviews: [{ note: 'v'.repeat(2_000) }],
        videoCuts: [{ filename: 'cut.mp4' }],
        composition: { layers: ['x'.repeat(2_000)] },
        videoComposition: { accepted: { version: 'v1' } },
        cast: [{ ingredientId: 'c-1', name: 'Hero', summary: 'c'.repeat(1_000) }],
        planningContext: { notes: 'n'.repeat(2_000) },
        userStory: 'u'.repeat(4_000),
        styleSpec: 's'.repeat(4_000),
      }));
      const heavyFields = [
        'treatment', 'plan', 'runs', 'videoDraft', 'videoReviews', 'videoCuts',
        'composition', 'videoComposition', 'cast', 'directive', 'planningContext',
        'userStory', 'styleSpec',
      ];
      listStoredProjects.mockResolvedValue(projects);
      cdService.listProjects.mockResolvedValueOnce(projects);
      cdService.getProjectsByIds.mockResolvedValueOnce(projects.slice(0, 2));
      const full = await request(app).get('/api/creative-director?view=full');
      const batch = await request(app).get('/api/creative-director?ids=cd-0,cd-1');
      const summary = await request(app).get('/api/creative-director');
      const named = await request(app).get('/api/creative-director?view=summary');
      expect(named.text).toBe(summary.text);
      expect(full.text).toBe(JSON.stringify(projects));
      expect(batch.text).toBe(JSON.stringify(projects.slice(0, 2)));
      expect(Buffer.byteLength(full.text)).toBeGreaterThan(3_000_000);
      expect(summary.status).toBe(200);
      expect(Buffer.byteLength(summary.text)).toBeLessThan(30_000);
      expect(summary.body).toEqual(projects.map(summarizeCreativeDirectorProject));
      for (const card of summary.body) {
        for (const field of heavyFields) {
          expect(card).not.toHaveProperty(field);
        }
      }
      const selected = await request(app).get('/api/creative-director?view=summary&ids=cd-1&limit=1');
      expect(selected.body).toEqual({ items: [summary.body[1]], total: 1, limit: 1, offset: 0 });
      expect((await request(app).get('/api/creative-director?view=invalid')).status).toBe(400);
    });

    it('slices the page in storage when pagination is requested without ids and forwards sort=updated', async () => {
      cdService.listProjectPage.mockResolvedValueOnce({ items: [{ id: 'cd-1' }, { id: 'cd-2' }], total: 5, limit: 2, offset: 1 });
      const r = await request(app).get('/api/creative-director?view=full&limit=2&offset=1');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ items: [{ id: 'cd-1' }, { id: 'cd-2' }], total: 5, limit: 2, offset: 1 });
      expect(cdService.listProjectPage).toHaveBeenCalledWith({ limit: 2, offset: 1, summary: false });
      expect(cdService.listProjects).not.toHaveBeenCalled();

      cdService.listProjectPage.mockResolvedValueOnce({ items: [], total: 0, limit: 50, offset: 0 });
      await request(app).get('/api/creative-director?offset=0');
      expect(cdService.listProjectPage).toHaveBeenLastCalledWith({ limit: 50, offset: 0, summary: true });

      cdService.listProjectPage.mockResolvedValueOnce({ items: [{ id: 'cd-newest' }], total: 1, limit: 10, offset: 0 });
      const sorted = await request(app).get('/api/creative-director?limit=10&sort=updated');
      expect(sorted.status).toBe(200);
      expect(cdService.listProjectPage).toHaveBeenLastCalledWith({ limit: 10, offset: 0, summary: true, sort: 'updated' });

      cdService.listProjectPage.mockResolvedValueOnce({ items: [{ id: 'cd-active' }], total: 1, limit: 10, offset: 0 });
      const inProgress = await request(app).get('/api/creative-director?limit=10&sort=updated&statusFilter=in-progress');
      expect(inProgress.status).toBe(200);
      expect(cdService.listProjectPage).toHaveBeenLastCalledWith({
        limit: 10, offset: 0, summary: true, sort: 'updated', statusFilter: 'in-progress',
      });

      expect((await request(app).get('/api/creative-director?sort=invalid')).status).toBe(400);
      expect((await request(app).get('/api/creative-director?statusFilter=unknown')).status).toBe(400);
    });

    // #4148 — batch-by-id so a caller referencing a handful of projects doesn't
    // pay for every project on the install.
    it('with ?ids= resolves only the named projects and never lists them all', async () => {
      cdService.getProjectsByIds.mockResolvedValueOnce([{ id: 'cd-2', name: 'B' }, { id: 'cd-9', name: 'I' }]);
      const r = await request(app).get('/api/creative-director?ids=cd-2,cd-9');
      expect(r.status).toBe(200);
      expect(r.body).toEqual([{ id: 'cd-2', name: 'B' }, { id: 'cd-9', name: 'I' }]);
      expect(cdService.getProjectsByIds).toHaveBeenCalledWith(['cd-2', 'cd-9']);
      expect(cdService.listProjects).not.toHaveBeenCalled();
    });

    it('trims and drops blank ids, and falls back to the full list when all are blank', async () => {
      cdService.getProjectsByIds.mockResolvedValueOnce([{ id: 'cd-2', name: 'B' }]);
      await request(app).get('/api/creative-director?ids=%20cd-2%20,,');
      expect(cdService.getProjectsByIds).toHaveBeenCalledWith(['cd-2']);

      const r = await request(app).get('/api/creative-director?view=full&ids=%20,,');
      expect(r.status).toBe(200);
      expect(r.body).toEqual([{ id: 'cd-1', name: 'A' }]);
      expect(cdService.listProjects).toHaveBeenCalled();
    });

    // Express hands `?ids=a&ids=b` over as an ARRAY — it must normalize through
    // the same trim / blank-drop / cap path as the CSV form.
    it('normalizes the repeated ?ids= array form identically to the CSV form', async () => {
      cdService.getProjectsByIds.mockResolvedValueOnce([{ id: 'cd-2', name: 'B' }]);
      await request(app).get('/api/creative-director?ids=%20cd-2%20&ids=&ids=cd-9');
      expect(cdService.getProjectsByIds).toHaveBeenCalledWith(['cd-2', 'cd-9']);

      const many = Array.from({ length: CREATIVE_DIRECTOR_IDS_BATCH_MAX + 1 }, (_, i) => `ids=cd-${i}`).join('&');
      const over = await request(app).get(`/api/creative-director?${many}`);
      expect(over.status).toBe(400);
    });

    // A project that arrived from a peer may carry any id the per-record sync
    // contract accepts (recordId, max 120) — the batch must still resolve it.
    it('accepts a peer-length (120-char) project id', async () => {
      const longId = `cd-${'a'.repeat(117)}`;
      cdService.getProjectsByIds.mockResolvedValueOnce([{ id: longId }]);
      const r = await request(app).get(`/api/creative-director?ids=${longId}`);
      expect(r.status).toBe(200);
      expect(cdService.getProjectsByIds).toHaveBeenCalledWith([longId]);
    });

    it('rejects an over-cap ids batch instead of silently truncating it', async () => {
      const ids = Array.from({ length: CREATIVE_DIRECTOR_IDS_BATCH_MAX + 1 }, (_, i) => `cd-${i}`).join(',');
      const r = await request(app).get(`/api/creative-director?ids=${ids}`);
      expect(r.status).toBe(400);
      expect(cdService.getProjectsByIds).not.toHaveBeenCalled();
      expect(cdService.listProjects).not.toHaveBeenCalled();
    });
  });

  describe('GET /:id', () => {
    it('returns 404 when project missing', async () => {
      cdService.getProject.mockResolvedValue(null);
      const r = await request(app).get('/api/creative-director/cd-missing');
      expect(r.status).toBe(404);
    });

    it('returns the project when found', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', name: 'A' });
      const r = await request(app).get('/api/creative-director/cd-1');
      expect(r.status).toBe(200);
      expect(r.body.id).toBe('cd-1');
    });

    it('with ?slim=1 drops runs[] + full treatment, keeps poll-essential fields', async () => {
      cdService.getProject.mockResolvedValue({
        id: 'cd-1', name: 'A', status: 'rendering', updatedAt: '2026-05-10T10:00:00Z',
        finalVideoId: null, failureReason: null,
        styleSpec: 'big blob of style notes that polling consumers do not need',
        runs: Array.from({ length: 50 }, (_, i) => ({ id: `run-${i}`, prompt: 'big payload' })),
        treatment: {
          logline: 'big logline text',
          synopsis: 'big synopsis text',
          scenes: [
            { sceneId: 's1', order: 0, status: 'accepted', intent: 'long intent text', visualPrompt: 'long prompt' },
            { sceneId: 's2', order: 1, status: 'rendering', intent: 'longer text', visualPrompt: 'longer prompt' },
          ],
        },
      });
      const r = await request(app).get('/api/creative-director/cd-1?slim=1');
      expect((await request(app).get('/api/creative-director/cd-1?view=summary')).body).toEqual(r.body);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        id: 'cd-1',
        status: 'rendering',
        updatedAt: '2026-05-10T10:00:00Z',
        finalVideoId: null,
        failureReason: null,
        treatment: {
          scenes: [
            { sceneId: 's1', order: 0, status: 'accepted' },
            { sceneId: 's2', order: 1, status: 'rendering' },
          ],
        },
      });
      expect(r.body.runs).toBeUndefined();
      expect(r.body.styleSpec).toBeUndefined();
      expect(r.body.treatment.logline).toBeUndefined();
      expect(r.body.treatment.scenes[0].intent).toBeUndefined();
    });

    it('slim mode tolerates a project with no treatment (empty scenes array)', async () => {
      cdService.getProject.mockResolvedValue({
        id: 'cd-2', status: 'draft', updatedAt: 'now',
      });
      const r = await request(app).get('/api/creative-director/cd-2?slim=1');
      expect(r.status).toBe(200);
      expect(r.body.treatment).toEqual({ scenes: [] });
      expect(r.body.finalVideoId).toBeNull();
      expect(r.body.failureReason).toBeNull();
    });
  });

  describe('POST /', () => {
    it('rejects body missing required fields', async () => {
      const r = await request(app).post('/api/creative-director').send({ name: 'x' });
      expect(r.status).toBe(400);
    });

    it('creates a project on a complete payload', async () => {
      cdService.createProject.mockResolvedValue({ id: 'cd-new', name: 'New' });
      const r = await request(app).post('/api/creative-director').send({
        name: 'New',
        aspectRatio: '16:9',
        quality: 'standard',
        modelId: 'ltx2_unified',
        targetDurationSeconds: 60,
      });
      expect(r.status).toBe(201);
      expect(r.body.id).toBe('cd-new');
    });

    it('rejects an invalid aspect ratio', async () => {
      const r = await request(app).post('/api/creative-director').send({
        name: 'New',
        aspectRatio: '4:3',
        quality: 'standard',
        modelId: 'ltx2_unified',
        targetDurationSeconds: 60,
      });
      expect(r.status).toBe(400);
    });
  });

  describe('PATCH /:id/treatment', () => {
    const treatmentBody = {
      logline: 'A cat finds a hat.',
      synopsis: 'Then puts it on.',
      scenes: [{
        sceneId: 'scene-1',
        order: 0,
        intent: 'Cat enters frame',
        prompt: 'A cat walks into view',
        durationSeconds: 4,
      }],
    };

    it('writes the treatment when shape is valid', async () => {
      cdService.setTreatment.mockResolvedValue({ id: 'cd-1', treatment: { scenes: [] } });
      const r = await request(app).patch('/api/creative-director/cd-1/treatment').send(treatmentBody);
      expect(r.status).toBe(200);
      expect(cdService.setTreatment).toHaveBeenCalled();
    });
    it('accepts a script but strips caller-supplied artifact metadata and rejects oversized scripts', async () => {
      cdService.setTreatment.mockResolvedValue({ id: 'cd-1' });
      const body = { ...treatmentBody, script: 'The cat enters.', artifact: { revision: 100 } };
      expect((await request(app).patch('/api/creative-director/cd-1/treatment').send(body)).status).toBe(200);
      expect(cdService.setTreatment.mock.lastCall[1].script).toBe(body.script);
      expect(cdService.setTreatment.mock.lastCall[1]).not.toHaveProperty('artifact');
      cdService.setTreatment.mockClear();
      expect((await request(app).patch('/api/creative-director/cd-1/treatment').send({ ...body, script: 'x'.repeat(50001) })).status).toBe(400);
      expect(cdService.setTreatment).not.toHaveBeenCalled();
    });
    // First-pass scene-frame seeding now fires from `setTreatment` itself
    // (the domain write, #1938) rather than this route, so its behavior is
    // asserted in services/creativeDirector/local.test.js.
  });

  describe('POST /:id/start', () => {
    it('flips draft → planning and triggers the orchestrator', async () => {
      cdService.getProject.mockResolvedValueOnce({ id: 'cd-1', name: 'A', status: 'draft' })
        .mockResolvedValue({ id: 'cd-1', name: 'A', status: 'planning' });
      cdService.updateProject.mockResolvedValue({});
      const r = await request(app).post('/api/creative-director/cd-1/start');
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(true);
      expect(r.body.project).toMatchObject({ id: 'cd-1', status: 'planning' });
      expect(cdService.updateProject).toHaveBeenCalledWith('cd-1', { status: 'planning' });
      expect(hook.startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
    });

    it('takes over an in-flight peer replica with a status write', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', name: 'A', status: 'rendering', peerReplica: true });
      cdService.updateProject.mockResolvedValue({});
      const r = await request(app).post('/api/creative-director/cd-1/start');
      expect(r.status).toBe(200);
      expect(cdService.updateProject).toHaveBeenCalledWith('cd-1', { status: 'rendering' });
      expect(hook.startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
    });

    it('leaves a complete project with its final video alone', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status: 'complete', finalVideoId: 'video-1' });
      const r = await request(app).post('/api/creative-director/cd-1/start');
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(true);
      expect(cdService.updateProject).not.toHaveBeenCalled();
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    it('logs a rejected background kick to stderr with the project id and stack, and still answers 200', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', name: 'A', status: 'draft' });
      cdService.updateProject.mockResolvedValue({});
      hook.startCreativeDirectorProject.mockRejectedValueOnce(new Error('enqueue exploded'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const r = await request(app).post('/api/creative-director/cd-1/start');
        await new Promise((resolve) => setImmediate(resolve));
        expect(r.status).toBe(200);
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('❌ CD start failed for cd-1: enqueue exploded'), expect.stringContaining('enqueue exploded'));
        expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('CD start failed'));
      } finally {
        errSpy.mockRestore();
        logSpy.mockRestore();
      }
    });

    it('resets failed scenes back to pending and re-fires orchestrator', async () => {
      cdService.getProject.mockResolvedValueOnce({
        id: 'cd-1',
        status: 'failed',
        treatment: { scenes: [
          { sceneId: 'scene-1', status: 'failed', retryCount: 3 },
          { sceneId: 'scene-2', status: 'accepted', retryCount: 0 },
        ] },
      });
      cdService.updateProject.mockResolvedValue({});
      cdService.updateScene.mockResolvedValue({});
      const r = await request(app).post('/api/creative-director/cd-1/start');
      expect(r.status).toBe(200);
      expect(cdService.updateScene).toHaveBeenCalledWith('cd-1', 'scene-1', { status: 'pending', retryCount: 0 });
      expect(cdService.updateScene).not.toHaveBeenCalledWith('cd-1', 'scene-2', expect.anything());
      expect(hook.startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
    });
  });

  describe('POST /:id/pause', () => {
    it('pauses an in-flight project', async () => {
      cdService.getProject.mockResolvedValueOnce({ id: 'cd-1', status: 'planning' })
        .mockResolvedValue({ id: 'cd-1', status: 'paused' });
      cdService.updateProject.mockResolvedValue({});
      const r = await request(app).post('/api/creative-director/cd-1/pause');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ id: 'cd-1', status: 'paused' });
      expect(cdService.updateProject).toHaveBeenCalledExactlyOnceWith('cd-1', { status: 'paused' });
    });

    it.each(['complete', 'failed', 'paused', 'draft'])('refuses to pause a %s project without writing it', async (status) => {
      // A peer replica proves the refusal also leaves its held run state alone —
      // any status write would release it (applyProjectPatch).
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status, finalVideoId: 'video-1', peerReplica: true });
      const r = await request(app).post('/api/creative-director/cd-1/pause');
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('INVALID_STATE');
      expect(cdService.updateProject).not.toHaveBeenCalled();
    });

    it('404s a missing project without writing it', async () => {
      cdService.getProject.mockResolvedValue(null);
      expect((await request(app).post('/api/creative-director/cd-gone/pause')).status).toBe(404);
      expect(cdService.updateProject).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/resume', () => {
    it.each(['rendering', 'complete', 'failed'])('refuses to resume a %s project', async (status) => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status });
      const r = await request(app).post('/api/creative-director/cd-1/resume');
      expect(r.status).toBe(409);
      expect(cdService.updateProject).not.toHaveBeenCalled();
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    it('flips paused → rendering and triggers the orchestrator', async () => {
      cdService.getProject.mockResolvedValueOnce({
        id: 'cd-1',
        status: 'paused',
        treatment: { scenes: [{ status: 'pending' }] },
      });
      cdService.updateProject.mockResolvedValue({});
      const r = await request(app).post('/api/creative-director/cd-1/resume');
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(true);
      // Resume must also CLEAR the reason: a stop parks the project with one, and
      // the overview/plan tabs render any non-empty failureReason in a red banner.
      expect(cdService.updateProject).toHaveBeenCalledWith('cd-1', { status: 'rendering', failureReason: null });
      expect(hook.startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
    });
  });

  describe('PATCH /:id/scene/:sceneId', () => {
    it('returns the updated scene and does not nudge orchestrator for non-terminal status', async () => {
      cdService.updateScene.mockResolvedValue({ sceneId: 'scene-1', status: 'rendering' });
      const r = await request(app)
        .patch('/api/creative-director/cd-1/scene/scene-1')
        .send({ status: 'rendering' });
      expect(r.status).toBe(200);
      expect(cdService.updateScene).toHaveBeenCalledWith('cd-1', 'scene-1', { status: 'rendering' });
      expect(hook.advanceAfterSceneSettled).not.toHaveBeenCalled();
    });

    it('nudges the orchestrator when a scene is accepted', async () => {
      cdService.updateScene.mockResolvedValue({ sceneId: 'scene-1', status: 'accepted' });
      const r = await request(app)
        .patch('/api/creative-director/cd-1/scene/scene-1')
        .send({ status: 'accepted' });
      expect(r.status).toBe(200);
      expect(hook.advanceAfterSceneSettled).toHaveBeenCalledWith('cd-1');
    });

    it('nudges the orchestrator when a scene is failed', async () => {
      cdService.updateScene.mockResolvedValue({ sceneId: 'scene-1', status: 'failed' });
      const r = await request(app)
        .patch('/api/creative-director/cd-1/scene/scene-1')
        .send({ status: 'failed' });
      expect(r.status).toBe(200);
      expect(hook.advanceAfterSceneSettled).toHaveBeenCalledWith('cd-1');
    });
  });

  describe('POST /:id/auto-cast (#1810)', () => {
    it('applies auto-cast to the project and returns the result', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ limit: 5 });
      expect(r.status).toBe(200);
      expect(autoCast.applyAutoCastToProject).toHaveBeenCalledWith('cd-1', { brief: undefined, types: undefined, limit: 5 });
      expect(r.body.added).toEqual([{ ingredientId: 'p1' }]);
    });

    it('400s on an over-cap limit', async () => {
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ limit: 999 });
      expect(r.status).toBe(400);
      expect(autoCast.applyAutoCastToProject).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/auto-cast — auto-compose (#1817)', () => {
    it('kicks off the treatment agent and reports composing when compose:true and the cast is seeded', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true });
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(true);
      expect(hook.startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
    });

    it('does not compose when compose is omitted', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({});
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(false);
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    it('does not compose when the project ends up with an empty cast', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({ project: { id: 'cd-1', cast: [] }, added: [], suggestions: [] });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true });
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(false);
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    it('never clobbers an existing treatment even with compose:true', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }], treatment: { scenes: [{ sceneId: 's1' }] } },
        added: [], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true });
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(false);
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    it('400s on a non-boolean compose', async () => {
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: 'yes' });
      expect(r.status).toBe(400);
      expect(autoCast.applyAutoCastToProject).not.toHaveBeenCalled();
    });

    it.each(['paused', 'failed'])('does not compose a %s project (orchestrator would no-op)', async (status) => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', status, cast: [{ ingredientId: 'p1' }] }, added: [], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true });
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(false);
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    // The opt-in flag is now threaded into applyAutoCastToProject's options
    // (#1938) so the cast merge + flag persist in a single write, rather than
    // the route issuing a second updateProject. The route's job here is to
    // forward the flag; the actual persist is asserted in autoCast.test.js.
    it('forwards generateFirstPass to auto-cast when composing with the flag set (#1867)', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true, generateFirstPass: true });
      expect(r.status).toBe(200);
      expect(autoCast.applyAutoCastToProject).toHaveBeenCalledWith('cd-1', expect.objectContaining({ generateFirstPass: true }));
      expect(cdService.updateProject).not.toHaveBeenCalledWith('cd-1', { generateFirstPass: true });
    });

    it('forwards generateFirstPass even when not composing this request (#1867) — the toggles are independent, and the project may only be started later via /:id/start', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPass: true });
      expect(r.status).toBe(200);
      expect(autoCast.applyAutoCastToProject).toHaveBeenCalledWith('cd-1', expect.objectContaining({ generateFirstPass: true }));
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
    });

    it('does not forward a truthy generateFirstPass when the flag is omitted', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true });
      expect(r.status).toBe(200);
      expect(autoCast.applyAutoCastToProject).toHaveBeenCalledWith('cd-1', expect.objectContaining({ generateFirstPass: undefined }));
    });
  });

  describe('POST /:id/auto-cast — first-pass gen (#1818)', () => {
    it('enqueues first-pass portraits for the added members and returns the summary', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      firstPass.enqueueFirstPassPortraits.mockResolvedValue({
        mode: 'local', enqueued: [{ ingredientId: 'p1', jobId: 'job-1' }], skipped: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPass: true });
      expect(r.status).toBe(200);
      // The project rides along so the CD renderBackend pin (#3231 Phase 3)
      // reaches the first-pass mode resolver.
      expect(firstPass.enqueueFirstPassPortraits).toHaveBeenCalledWith(
        [{ ingredientId: 'p1' }],
        expect.objectContaining({ id: 'cd-1' }),
      );
      expect(r.body.firstPass).toEqual({ mode: 'local', enqueued: [{ ingredientId: 'p1', jobId: 'job-1' }], skipped: [] });
    });

    it('does not enqueue when generateFirstPass is omitted', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({});
      expect(r.status).toBe(200);
      expect(firstPass.enqueueFirstPassPortraits).not.toHaveBeenCalled();
      expect(r.body.firstPass).toBeUndefined();
    });

    it('does not enqueue when nothing was added', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({ project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [], suggestions: [] });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPass: true });
      expect(r.status).toBe(200);
      expect(firstPass.enqueueFirstPassPortraits).not.toHaveBeenCalled();
      expect(r.body.firstPass).toBeUndefined();
    });

    it('composes and generates first-pass portraits together', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      firstPass.enqueueFirstPassPortraits.mockResolvedValue({ mode: 'local', enqueued: [{ ingredientId: 'p1', jobId: 'j' }], skipped: [] });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ compose: true, generateFirstPass: true });
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(true);
      expect(hook.startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
      expect(firstPass.enqueueFirstPassPortraits).toHaveBeenCalledWith(
        [{ ingredientId: 'p1' }],
        expect.objectContaining({ id: 'cd-1' }),
      );
    });

    it('400s on a non-boolean generateFirstPass', async () => {
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPass: 'yes' });
      expect(r.status).toBe(400);
      expect(autoCast.applyAutoCastToProject).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/auto-cast — first-pass music bed (#1928)', () => {
    it('enqueues a first-pass music bed and returns the summary', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', name: 'A', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      firstPassMusicBed.enqueueFirstPassMusicBed.mockResolvedValue({ mode: 'musicgen', enqueued: true, jobId: 'job-1' });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPassMusicBed: true });
      expect(r.status).toBe(200);
      expect(firstPassMusicBed.enqueueFirstPassMusicBed).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cd-1', name: 'A' }),
      );
      expect(r.body.firstPassMusicBed).toEqual({ mode: 'musicgen', enqueued: true, jobId: 'job-1' });
    });

    it('does not enqueue when generateFirstPassMusicBed is omitted', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({});
      expect(r.status).toBe(200);
      expect(firstPassMusicBed.enqueueFirstPassMusicBed).not.toHaveBeenCalled();
      expect(r.body.firstPassMusicBed).toBeUndefined();
    });

    it('does not require added members — unlike portraits, it can run on a re-cast with no new members', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [], suggestions: [],
      });
      firstPassMusicBed.enqueueFirstPassMusicBed.mockResolvedValue({ mode: 'musicgen', enqueued: true, jobId: 'job-1' });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPassMusicBed: true });
      expect(r.status).toBe(200);
      expect(firstPassMusicBed.enqueueFirstPassMusicBed).toHaveBeenCalled();
      expect(r.body.firstPassMusicBed).toEqual({ mode: 'musicgen', enqueued: true, jobId: 'job-1' });
    });

    it('composes, generates first-pass portraits, and the music bed together', async () => {
      autoCast.applyAutoCastToProject.mockResolvedValue({
        project: { id: 'cd-1', cast: [{ ingredientId: 'p1' }] }, added: [{ ingredientId: 'p1' }], suggestions: [],
      });
      firstPass.enqueueFirstPassPortraits.mockResolvedValue({ mode: 'local', enqueued: [{ ingredientId: 'p1', jobId: 'j' }], skipped: [] });
      firstPassMusicBed.enqueueFirstPassMusicBed.mockResolvedValue({ mode: 'musicgen', enqueued: true, jobId: 'job-2' });
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast')
        .send({ compose: true, generateFirstPass: true, generateFirstPassMusicBed: true });
      expect(r.status).toBe(200);
      expect(r.body.composing).toBe(true);
      expect(r.body.firstPass).toEqual({ mode: 'local', enqueued: [{ ingredientId: 'p1', jobId: 'j' }], skipped: [] });
      expect(r.body.firstPassMusicBed).toEqual({ mode: 'musicgen', enqueued: true, jobId: 'job-2' });
    });

    it('400s on a non-boolean generateFirstPassMusicBed', async () => {
      const r = await request(app).post('/api/creative-director/cd-1/auto-cast').send({ generateFirstPassMusicBed: 'yes' });
      expect(r.status).toBe(400);
      expect(autoCast.applyAutoCastToProject).not.toHaveBeenCalled();
    });
  });

  // CDO Phase 4 (#2186) — studio UI routes.
  describe('GET /tools', () => {
    it('returns the tool catalog + mode + budget', async () => {
      const r = await request(app).get('/api/creative-director/tools');
      expect(r.status).toBe(200);
      expect(r.body.tools).toEqual([{ id: 'universe_create', costClass: 'free', longRunning: false, destructive: false }]);
      expect(r.body.mode).toBe('dry-run');
      expect(r.body.budget).toEqual({ withinBudget: false, exceeded: 'actions' });
    });

    it('reports project-budget exhaustion when ?projectId has a saturated budgetCap', async () => {
      const domainUsage = await import('../services/domainUsage.js');
      domainUsage.getDomainBudgetStatus.mockResolvedValueOnce({ withinBudget: true, exceeded: null });
      cdService.getProject.mockResolvedValueOnce({
        id: 'cd-1',
        directive: { goal: 'Make a noir series', constraints: { budgetCap: 2 } },
      });
      creativeTools.getProjectBudgetStatus.mockResolvedValueOnce({
        withinBudget: false,
        exceeded: 'actions',
        budgetCap: 2,
        used: 2,
      });

      const r = await request(app).get('/api/creative-director/tools?projectId=cd-1');
      expect(r.status).toBe(200);
      expect(creativeTools.getProjectBudgetStatus).toHaveBeenCalledWith('cd-1', 2);
      expect(r.body.budget).toEqual({
        withinBudget: false,
        exceeded: 'actions',
        reason: 'project-budget',
        project: { withinBudget: false, exceeded: 'actions', budgetCap: 2, used: 2 },
      });
    });

    it('defers to shared cos budget when ?projectId has budgetCap = null', async () => {
      const domainUsage = await import('../services/domainUsage.js');
      domainUsage.getDomainBudgetStatus.mockResolvedValueOnce({ withinBudget: true, exceeded: null });
      cdService.getProject.mockResolvedValueOnce({
        id: 'cd-1',
        directive: { goal: 'Make a noir series', constraints: { budgetCap: null } },
      });

      const r = await request(app).get('/api/creative-director/tools?projectId=cd-1');
      expect(r.status).toBe(200);
      expect(creativeTools.getProjectBudgetStatus).not.toHaveBeenCalled();
      expect(r.body.budget).toEqual({ withinBudget: true, exceeded: null });
    });

    it('400s on a malformed array projectId query parameter', async () => {
      const r = await request(app).get('/api/creative-director/tools?projectId=a&projectId=b');
      expect(r.status).toBe(400);
    });
  });

  describe('POST /:id/directive', () => {
    it('sets a directive, clears the plan, flips to planning, and nudges the advance loop', async () => {
      const planAdvance = await import('../services/creativeDirector/planAdvance.js');
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status: 'draft' });
      const r = await request(app).post('/api/creative-director/cd-1/directive')
        .send({ goal: 'Make a noir series', deliverables: ['story'], constraints: { budgetCap: 10 } });
      expect(r.status).toBe(200);
      expect(cdService.updateProject).toHaveBeenCalledWith('cd-1', expect.objectContaining({
        plan: null, status: 'planning', directive: expect.objectContaining({ goal: 'Make a noir series' }),
      }));
      expect(planAdvance.advanceAfterPlanStepSettled).toHaveBeenCalledWith('cd-1');
    });

    it('leaves a paused project parked (no advance)', async () => {
      const planAdvance = await import('../services/creativeDirector/planAdvance.js');
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status: 'paused' });
      const r = await request(app).post('/api/creative-director/cd-1/directive').send({ goal: 'x' });
      expect(r.status).toBe(200);
      expect(planAdvance.advanceAfterPlanStepSettled).not.toHaveBeenCalled();
    });

    it('400s on a missing goal', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status: 'draft' });
      const r = await request(app).post('/api/creative-director/cd-1/directive').send({ deliverables: ['x'] });
      expect(r.status).toBe(400);
    });

    it('404s on an unknown project', async () => {
      cdService.getProject.mockResolvedValue(null);
      const r = await request(app).post('/api/creative-director/nope/directive').send({ goal: 'x' });
      expect(r.status).toBe(404);
    });
  });

  describe('POST /:id/replan', () => {
    it('clears the plan and re-runs the planner', async () => {
      const planAdvance = await import('../services/creativeDirector/planAdvance.js');
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status: 'rendering', directive: { goal: 'x' } });
      const r = await request(app).post('/api/creative-director/cd-1/replan');
      expect(r.status).toBe(200);
      expect(cdService.updateProject).toHaveBeenCalledWith('cd-1', { plan: null, status: 'planning', failureReason: null });
      expect(planAdvance.advanceAfterPlanStepSettled).toHaveBeenCalledWith('cd-1');
    });

    it('400s when the project has no directive', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', status: 'draft', directive: null });
      const r = await request(app).post('/api/creative-director/cd-1/replan');
      expect(r.status).toBe(400);
    });
  });

  describe('PATCH /:id/plan — stepId grammar (#2773)', () => {
    const validStep = { stepId: 'create-series', toolName: 'pipeline_createSeries', args: { name: 'Nova' }, dependsOn: [] };

    // Each case catches a different graph defect that otherwise reaches the
    // executor as ambiguous identity or a permanently unrunnable consumer.
    it.each([
      ['duplicate identity', [{ stepId: 'a' }, { stepId: 'a' }], 'Duplicate step ID'],
      ['missing producer', [{ stepId: 'a', dependsOn: ['missing'] }], 'Unknown dependency'],
      ['self dependency', [{ stepId: 'a', dependsOn: ['a'] }], 'Dependency cycle'],
      ['cycle behind a runnable root', [
        { stepId: 'root' }, { stepId: 'a', dependsOn: ['root', 'b'] }, { stepId: 'b', dependsOn: ['a'] },
      ], 'Dependency cycle'],
    ])('rejects %s before saving or dispatching', async (_name, steps, message) => {
      const planAdvance = await import('../services/creativeDirector/planAdvance.js');
      const r = await request(app).patch('/api/creative-director/cd-1/plan')
        .send({ steps: steps.map(step => ({ ...validStep, ...step })) });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toContain(message);
      expect(cdService.setPlan).not.toHaveBeenCalled();
      expect(planAdvance.advanceAfterPlanStepSettled).not.toHaveBeenCalled();
    });

    it('accepts forward and shared dependencies without reordering the authored plan', async () => {
      const planAdvance = await import('../services/creativeDirector/planAdvance.js');
      const steps = [
        { ...validStep, stepId: 'cut', dependsOn: ['left', 'right'] },
        { ...validStep, stepId: 'left', dependsOn: ['source'] },
        { ...validStep, stepId: 'right', dependsOn: ['source'] },
        { ...validStep, stepId: 'source' },
      ];
      cdService.getProject.mockResolvedValue({ id: 'cd-1' });
      cdService.setPlan.mockResolvedValue({ id: 'cd-1', plan: { steps } });
      const r = await request(app).patch('/api/creative-director/cd-1/plan').send({ steps });
      expect(r.status).toBe(200);
      expect(cdService.setPlan).toHaveBeenCalledWith('cd-1', { steps });
      expect(planAdvance.advanceAfterPlanStepSettled).toHaveBeenCalledWith('cd-1');
    });

    it('accepts a word/hyphen stepId', async () => {
      cdService.getProject.mockResolvedValue({ id: 'cd-1', directive: { goal: 'x', constraints: {} } });
      cdService.setPlan.mockResolvedValue({ id: 'cd-1', plan: { steps: [validStep] } });
      const r = await request(app).patch('/api/creative-director/cd-1/plan').send({ steps: [validStep] });
      expect(r.status).toBe(200);
      expect(cdService.setPlan).toHaveBeenCalled();
    });

    it('rejects a plan that violates commission output controls', async () => {
      cdService.getProject.mockResolvedValue({
        id: 'cd-1', directive: { goal: 'image', constraints: { targetAbility: 'image' } },
      });
      creativeTools.getCommissionPlanError.mockReturnValueOnce('Tool is not allowed for an image commission');
      const r = await request(app).patch('/api/creative-director/cd-1/plan').send({ steps: [validStep] });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('INVALID_COMMISSION_PLAN');
      expect(cdService.setPlan).not.toHaveBeenCalled();
    });

    it('400s on a stepId with a dot (unreferenceable by the result-reference grammar)', async () => {
      const r = await request(app).patch('/api/creative-director/cd-1/plan')
        .send({ steps: [{ ...validStep, stepId: 'create.series' }] });
      expect(r.status).toBe(400);
    });

    it('400s on a stepId with a space', async () => {
      const r = await request(app).patch('/api/creative-director/cd-1/plan')
        .send({ steps: [{ ...validStep, stepId: 'create series' }] });
      expect(r.status).toBe(400);
    });
  });

  describe('a scene that waits for a decision (#25880)', () => {
    const paidProject = (scene, over = {}) => ({
      id: 'cd-1', status: 'paused', renderBackend: { video: { mode: 'fal' } },
      treatment: { scenes: [{ sceneId: 's1', order: 0, ...scene }] }, ...over,
    });
    const held = { status: 'failed', renderHold: { kind: 'uncertain', reason: 'Scene 1 may already be billed.' } };

    it('refuses a Resume that could only pause again, and an agent patch that would render it', async () => {
      cdService.getProject.mockResolvedValue(paidProject(held));
      const resumed = await request(app).post('/api/creative-director/cd-1/resume');
      expect(resumed.status).toBe(409);
      expect(resumed.body).toMatchObject({ code: 'SCENE_NEEDS_DECISION', error: expect.stringContaining('may already be billed') });
      expect(hook.startCreativeDirectorProject).not.toHaveBeenCalled();
      expect((await request(app).patch('/api/creative-director/cd-1/scene/s1').send({ status: 'pending' })).status).toBe(409);
      expect(cdService.updateScene).not.toHaveBeenCalled();
    });

    it('keeps a held scene when Start restarts a failed project', async () => {
      cdService.getProject.mockResolvedValue(paidProject(held, { status: 'failed' }));
      expect((await request(app).post('/api/creative-director/cd-1/start')).status).toBe(200);
      expect(cdService.updateScene).not.toHaveBeenCalled();
    });

    it('applies the answer, and accepts only the known ones', async () => {
      cdService.getProject.mockResolvedValue(paidProject(held));
      expect((await request(app).post('/api/creative-director/cd-1/scene/s1/action').send({ action: 'retry' })).status).toBe(400);
      expect((await request(app).post('/api/creative-director/cd-1/scene/s1/action').send({ action: 'render-again' })).status).toBe(200);
      expect(cdService.updateScene).toHaveBeenCalledExactlyOnceWith('cd-1', 's1', { status: 'pending', retryCount: 0, renderHold: null });
    });
  });

  describe('POST /:id/plan/step/:stepId', () => {
    const projectWithStep = (status = 'rendering') => ({
      id: 'cd-1', status, directive: { goal: 'x' },
      plan: { steps: [{ stepId: 'draft', toolName: 'story_generateStep', status: 'blocked' }] },
    });

    it('skips a step, then nudges the advance loop', async () => {
      const planAdvance = await import('../services/creativeDirector/planAdvance.js');
      cdService.getProject.mockResolvedValue(projectWithStep());
      const r = await request(app).post('/api/creative-director/cd-1/plan/step/draft').send({ action: 'skip' });
      expect(r.status).toBe(200);
      expect(cdService.updatePlanStep).toHaveBeenCalledWith('cd-1', 'draft', expect.objectContaining({ status: 'skipped' }));
      expect(planAdvance.advanceAfterPlanStepSettled).toHaveBeenCalledWith('cd-1');
    });

    it('retries a step, resetting it to pending', async () => {
      cdService.getProject.mockResolvedValue(projectWithStep());
      const r = await request(app).post('/api/creative-director/cd-1/plan/step/draft').send({ action: 'retry' });
      expect(r.status).toBe(200);
      expect(cdService.updatePlanStep).toHaveBeenCalledWith('cd-1', 'draft', { status: 'pending', retryCount: 0, result: null });
    });

    it('clears a plan-level pause (paused → rendering) before advancing', async () => {
      cdService.getProject.mockResolvedValue(projectWithStep('paused'));
      const r = await request(app).post('/api/creative-director/cd-1/plan/step/draft').send({ action: 'retry' });
      expect(r.status).toBe(200);
      expect(cdService.updateProject).toHaveBeenCalledWith('cd-1', { status: 'rendering', failureReason: null });
    });

    it('404s on an unknown step', async () => {
      cdService.getProject.mockResolvedValue(projectWithStep());
      const r = await request(app).post('/api/creative-director/cd-1/plan/step/ghost').send({ action: 'skip' });
      expect(r.status).toBe(404);
    });

    it('400s on an invalid action', async () => {
      cdService.getProject.mockResolvedValue(projectWithStep());
      const r = await request(app).post('/api/creative-director/cd-1/plan/step/draft').send({ action: 'nuke' });
      expect(r.status).toBe(400);
    });
  });
});
