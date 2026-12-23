import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const state = vi.hoisted(() => ({ today: '2026-03-01', catalog: [], ideas: [], threads: [], videos: [], tracks: [], works: [], scripts: {}, gone: new Set() }));

vi.mock('../services/brain/brainStorage.js', () => ({
  getIdeas: async () => state.ideas,
  getThreadListRows: async () => state.threads,
  updateWith: async (_type, id, fn) => {
    const idea = state.ideas.find((entry) => entry.id === id);
    return idea ? Object.assign(idea, fn({ ...idea })) : null;
  },
}));
vi.mock('../services/musicVideo/projects/projects.js', () => ({ listProjectFields: async () => state.videos, getProjectSummariesByIds: vi.fn() }));
vi.mock('../services/tracks/index.js', () => ({ listTrackSearchRows: async () => state.tracks }));
vi.mock('../services/writersRoom/local.js', () => ({ listWorks: async () => state.works, getWork: vi.fn() }));
vi.mock('../services/writersRoom/search/scriptText.js', () => ({ readScriptText: async (work) => state.scripts[work.id] ?? '' }));
vi.mock('../services/threadRefs.js', () => ({
  resolveThreadRefsBatch: async (lists) => lists.map((refs) => refs.map((ref) => ({ ...ref, resolved: !state.gone.has(ref.id) }))),
}));
vi.mock('../services/catalogDB/ingredients.js', () => ({ listIngredients: async () => ({ items: state.catalog }) }));
vi.mock('../services/userTimezone.js', () => ({ userLocalToday: async () => state.today, getUserTimezone: async () => 'UTC' }));

import routes from './brainIdeaProjects.js';

const app = express();
app.use(express.json());
app.use('/api/brain', routes);
app.use(errorMiddleware);

const LINE = 'the lighthouse counts every ship that sleeps';
const IDEA = { id: 'idea-1', title: 'Keeper', oneLiner: LINE, createdAt: '2026-01-01T00:00:00.000Z' };
const video = (id, extra = {}) => ({ id, name: `Video ${id}`, createdAt: '2026-01-05T00:00:00.000Z', status: 'draft', prompt: LINE, ...extra });
const matches = async () => (await request(app).get('/api/brain/idea-matches')).body.matches;
const link = (projectId) => ({ id: 't', status: 'done', refs: [{ kind: 'brain.idea', id: IDEA.id }, { kind: 'music-video', id: projectId }] });

beforeEach(() => {
  Object.assign(state, { today: '2026-03-01', catalog: [], ideas: [{ ...IDEA }, { id: 'idea-2', title: 'Soup', oneLiner: 'A recipe for cold days', createdAt: IDEA.createdAt }], threads: [], videos: [], tracks: [], works: [], scripts: {}, gone: new Set() });
});

describe('Brain idea matches', () => {
  it('proposes the finished video over a draft with the same words, with the reason, and nothing for an unrelated idea', async () => {
    state.videos = [video('draft', { createdAt: '2026-02-01T00:00:00.000Z' }), video('done', { status: 'complete' })];
    expect(await matches()).toEqual([{
      ideaId: 'idea-1', ideaTitle: 'Keeper', ideaCreatedAt: IDEA.createdAt, target: 'music-video',
      project: { kind: 'music-video', id: 'done', name: 'Video done', url: '/music-video/done' }, reason: `Both say “${LINE}”`,
    }]);
  });

  it('reads track lyrics and the script of a Writers Room work', async () => {
    state.videos = [video('mv', { prompt: null, trackId: 'track-1' })];
    state.tracks = [{ id: 'track-1', title: 'Song', lyrics: LINE }];
    expect((await matches())[0].project.id).toBe('mv');
    state.videos = [];
    state.works = [{ id: 'work-1', title: 'Script', kind: 'short-story', createdAt: '2026-01-05T00:00:00.000Z' }];
    state.scripts = { 'work-1': LINE };
    expect((await matches())[0]).toMatchObject({ target: 'screenplay', project: { kind: 'work', url: '/writers-room/works/work-1' } });
  });

  it('remembers "Not this" for every version of the video and offers the next different project', async () => {
    state.videos = [video('v1', { status: 'complete' }), video('v2', { status: 'complete', rootProjectId: 'v1' }), video('other')];
    const res = await request(app).post('/api/brain/idea-matches/refuse').send({ ideaId: 'idea-1', projectId: 'v2' });
    expect(res.body.notDevelopedAs).toEqual(['v2']);
    expect((await matches()).map(({ project }) => project.id)).toEqual(['other']);
    await request(app).post('/api/brain/idea-matches/refuse').send({ ideaId: 'idea-1', projectId: 'other' });
    expect(await matches()).toEqual([]);
  });

  it('says which words two different names share', async () => {
    state.ideas = [{ id: 'idea-3', title: 'The Glass, City Lights', createdAt: IDEA.createdAt }];
    state.videos = [video('mv', { name: 'Glass City', prompt: null })];
    expect((await matches())[0].reason).toBe('Both names have “Glass” and “City”');
  });

  it('never proposes for a done or already developed idea, until its project is gone', async () => {
    state.videos = [video('done', { status: 'complete' })];
    state.threads = [link('elsewhere')];
    expect(await matches()).toEqual([]);
    state.gone.add('elsewhere');
    expect(await matches()).toHaveLength(1);
    state.ideas[0].status = 'done';
    expect(await matches()).toEqual([]);
  });

  it('answers 404 for an unknown idea and rejects an incomplete refusal', async () => {
    expect((await request(app).post('/api/brain/idea-matches/refuse').send({ ideaId: 'gone', projectId: 'p' })).status).toBe(404);
    expect((await request(app).post('/api/brain/idea-matches/refuse').send({ ideaId: 'idea-1' })).status).toBe(400);
  });
});

describe('Ideas to start from', () => {
  const idea = (n, extra = {}) => ({ id: `b${n}`, title: `Idea ${n}`, oneLiner: `Thought ${n}`, createdAt: `2026-01-0${n}T00:00:00.000Z`, ...extra });
  const note = (n, extra = {}) => ({ id: `c${n}`, name: `Note ${n}`, payload: { summary: `# Note ${n}  \n\nImported words ${n}` }, createdAt: `2026-02-0${n}T00:00:00.000Z`, ...extra });
  const suggest = async (query = '') => (await request(app).get(`/api/brain/idea-suggestions${query}`)).body.ideas;
  const ids = (ideas) => ideas.map(({ source }) => source.id);

  it('offers the newest Brain idea every day, and a different older idea and imported note each day', async () => {
    state.ideas = [1, 2, 3, 4].map((n) => idea(n));
    state.catalog = [note(1), note(2)];
    const first = await suggest();
    expect(ids(first)[0]).toBe('b4');
    expect(first.map(({ source }) => source.kind)).toEqual(['brain.idea', 'brain.idea', 'catalog.ingredient']);
    expect(await suggest()).toEqual(first);
    state.today = '2026-03-02';
    const next = await suggest();
    expect(ids(next)[0]).toBe('b4');
    expect(ids(next)[1]).not.toBe(ids(first)[1]);
    expect(ids(next)[2]).not.toBe(ids(first)[2]);
  });

  it('gives an imported note its own words as the excerpt, not its title again, and the full text for the form', async () => {
    state.ideas = [];
    state.catalog = [note(1), note(2, { payload: { summary: '# Note 2  \n' } })];
    expect(await suggest()).toEqual([{ source: { kind: 'catalog.ingredient', id: 'c1' }, title: 'Note 1', excerpt: 'Imported words 1', text: '# Note 1  \n\nImported words 1', createdAt: '2026-02-01T00:00:00.000Z' }]);
  });

  it('leaves out done, developed and probably made ideas, but search still finds the last kind in both stores', async () => {
    state.ideas = [idea(1, { status: 'done' }), idea(2), idea(3, { oneLiner: LINE }), idea(4)];
    state.catalog = [note(1), note(2)];
    state.videos = [video('made', { status: 'complete' })];
    state.threads = [{ id: 't', status: 'open', refs: [{ kind: 'brain.idea', id: 'b2' }, { kind: 'work', id: 'w' }] },
      { id: 't2', status: 'open', refs: [{ kind: 'catalog.ingredient', id: 'c1' }, { kind: 'music-video', id: 'mv' }] }];
    expect(ids(await suggest('?limit=10'))).toEqual(['b4', 'c2']);
    expect(ids(await suggest('?q=LIGHTHOUSE%20ship'))).toEqual(['b3']);
    expect(ids(await suggest('?q=words'))).toEqual(['c2']);
  });
});
