import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const state = vi.hoisted(() => ({}));

vi.mock('../services/brain/brainStorage.js', () => ({
  loadMeta: async () => ({ ...state.meta }),
  updateMeta: async (updates) => Object.assign(state.meta, updates),
  getProjects: async () => state.projects,
  getIdeas: async () => state.ideas,
  getThreadListRows: async () => [],
  updateWith: async (type, id, fn) => {
    const record = state[type].find((entry) => entry.id === id);
    return record ? Object.assign(record, fn({ ...record }), { updatedAt: new Date().toISOString() }) : null;
  },
}));
vi.mock('../services/brain/ideaProjects.js', async () => ({
  ideaKey: (kind, id) => `${kind}:${id}`,
  isOpenIdea: (idea) => idea.status !== 'done',
  developedIdeaKeys: async () => new Set(),
  proposeIdeaMatches: async () => state.matches,
  refuseIdeaMatch: async (ideaId, projectId) => { state.matches = state.matches.filter((match) => match.ideaId !== ideaId || match.project.id !== projectId); return { id: ideaId }; },
  allowIdeaMatch: async (ideaId, projectId) => { state.undone.push([ideaId, projectId]); return { id: ideaId }; },
}));
vi.mock('../services/brain/developIdea.js', () => ({ developIdea: async ({ source, target, targetId }) => {
  state.linked.push([source.id, target, targetId]);
  state.matches = state.matches.filter((match) => match.ideaId !== source.id);
  return { thread: {} };
}, undevelopIdea: async ({ source, ref }) => { state.undone.push([source.id, ref.kind, ref.id]); return { unlinked: true }; } }));
vi.mock('../services/catalogDB/ingredients.js', () => ({
  listIngredients: async () => ({ items: state.catalog }),
  setIngredientPayloadKey: async (id, key, value) => { const note = state.catalog.find((entry) => entry.id === id); if (value === null) delete note.payload[key]; else note.payload[key] = value; return note; },
}));
vi.mock('../services/musicVideo/projects/projects.js', () => ({ listProjectFields: async () => state.videos }));
vi.mock('../services/identity.js', () => ({ getGoals: async () => ({ goals: state.goals }) }));
vi.mock('../services/autobiography.js', () => ({ getPromptSuggestions: async () => state.prompts }));
vi.mock('../services/instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => state.autobiography }));
vi.mock('../services/userTimezone.js', () => ({ userLocalToday: async () => new Date().toISOString().slice(0, 10), getUserTimezone: async () => state.timezone }));
vi.mock('../services/reviewQueueTriageStore.js', () => ({ listReviewQueueTriage: async () => state.triage }));

import routes from './brainQuestion.js';
import { answerQuestion } from '../services/brain/brainQuestion.js';

const app = express();
app.use(express.json());
app.use('/api/brain', routes);
app.use(errorMiddleware);

const read = async () => (await request(app).get('/api/brain/question')).body;
const ask = async () => (await read()).question;
const nextDay = () => vi.setSystemTime(Date.now() + 86_400_000);
const answer = (question, id) => answerQuestion(question.id, id);
const old = (n) => `2025-01-0${n}T00:00:00.000Z`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-01T12:00:00.000Z') });
  Object.assign(state, {
    meta: {}, projects: [], ideas: [], matches: [], catalog: [], videos: [], goals: [], prompts: [], linked: [], undone: [], triage: [], autobiography: false, timezone: 'UTC',
  });
});
afterEach(() => vi.useRealTimers());

describe('GET /api/brain/question', () => {
  it('asks nothing when nothing needs an answer', async () => {
    state.projects = [
      { id: 'fresh', name: 'Fresh', status: 'active', updatedAt: '2026-02-20T00:00:00.000Z' },
      { id: 'done', name: 'Done', status: 'done', updatedAt: old(1) },
      { id: 'archived', name: 'Archived', archived: true, updatedAt: old(1) },
    ];
    state.prompts = [{ id: 'childhood-0', text: 'Your first home?' }];
    expect(await read()).toEqual({ question: null, staleProjects: [] });
  });

  it('keeps one question all day, asks nothing more once it is answered, and never asks it again', async () => {
    state.projects = [2, 1].map((n) => ({ id: `p${n}`, name: `Project ${n}`, status: 'active', updatedAt: old(n), nextAction: 'Call the printer' }));
    const first = await ask();
    expect(first).toMatchObject({ id: 'project:p1', answers: [{ id: 'keep' }, { id: 'someday' }, { id: 'done' }], summary: 'Untouched for 424 days. Next was: Call the printer' });
    expect(await ask()).toEqual(first);
    await answer(first, 'keep');
    expect(await read()).toMatchObject({ question: null, staleProjects: [{ id: 'p2' }] });

    nextDay();
    const second = await ask();
    expect(second.id).toBe('project:p2');
    await answer(second, 'done');
    expect(state.projects.find(({ id }) => id === 'p2').status).toBe('done');
    nextDay();
    expect(await ask()).toBeNull();
  });

  it('puts "Not now" aside until its snooze ends, and asks something else meanwhile', async () => {
    state.projects = [1, 2].map((n) => ({ id: `p${n}`, name: `Project ${n}`, updatedAt: old(n) }));
    const first = await ask();
    state.triage = [{ actionKey: `brain.question:${first.id}`, snoozedUntil: '2026-03-08T12:00:00.000Z', dismissed: false }];
    expect(await ask()).toBeNull();
    nextDay();
    expect((await ask()).id).toBe('project:p2');
    vi.setSystemTime(new Date('2026-03-09T12:00:00.000Z'));
    expect((await ask()).id).toBe(first.id);
  });

  it('takes turns between kinds, and a match is linked or refused for good', async () => {
    const match = (id) => ({ ideaId: id, ideaTitle: `Idea ${id}`, ideaCreatedAt: old(1), target: 'music-video', reason: 'Both say “x”', project: { id: `mv-${id}`, name: 'Harbor', url: '/music-video/mv' } });
    state.matches = [match('i1'), match('i2')];
    state.projects = [{ id: 'p1', name: 'Project', updatedAt: old(1) }];
    const seen = {};
    for (let day = 0; day < 4; day += 1) {
      const question = await ask();
      if (question) {
        const [kind, ref] = question.id.split(':');
        seen[kind] = [...(seen[kind] ?? []), ref];
        await answer(question, { match: ref === 'i1' ? 'link' : 'not-this', project: 'someday' }[kind]);
      }
      nextDay();
    }
    expect(seen).toEqual({ match: ['i1', 'i2'], project: ['p1'] });
    expect(state.linked).toEqual([['i1', 'music-video', 'mv-i1']]);
  });

  it('drops a Brain idea and an imported note without asking about either again', async () => {
    state.ideas = [{ id: 'i1', title: 'Lighthouse', oneLiner: 'A keeper counts ships', createdAt: old(1) }];
    state.catalog = [{ id: 'c1', name: 'Old note', payload: { summary: 'Words from years ago' }, createdAt: old(2) }];
    const first = await ask();
    expect(first).toMatchObject({ id: 'idea:brain.idea:i1', answers: [{ id: 'drop' }], link: { to: '/brain/ideas/ideas/i1' } });
    await answer(first, 'drop');
    nextDay();
    const second = await ask();
    expect(second).toMatchObject({ id: 'idea:catalog.ingredient:c1', link: { to: '/catalog/idea/c1' } });
    await answer(second, 'drop');
    expect([state.ideas[0].status, state.catalog[0].payload.status]).toEqual(['done', 'done']);
    nextDay();
    expect(await ask()).toBeNull();
  });

  it('asks about a creative goal only when a video was finished after its last check-in', async () => {
    const video = (id, createdAt, status = 'complete') => ({ id, name: `Video ${id}`, createdAt, status });
    state.goals = [
      { id: 'g1', title: 'Make films', status: 'active', category: 'creative', createdDate: '2025-01-01', checkIns: [{ date: '2025-06-01', progressPct: 10 }] },
      { id: 'g2', title: 'Run', status: 'active', category: 'health', createdDate: '2025-01-01' },
    ];
    state.videos = [video('before', '2025-05-01T00:00:00.000Z'), video('draft', '2025-07-01T00:00:00.000Z', 'draft')];
    expect(await ask()).toBeNull();
    state.videos.push(video('same-day', '2025-06-01T18:00:00.000Z'), video('after', '2025-08-01T00:00:00.000Z'), video('later', '2025-09-01T00:00:00.000Z'));
    expect(await ask()).toMatchObject({ id: 'goal:g1', answers: [], summary: 'Since your last check-in you made “Video later” and 1 more.', link: { to: '/goals/list/g1' } });
    // PortOS's own assessment is no news from the user.
    state.goals[0].checkIns.push({ id: 'ci-1', date: '2026-02-01', status: 'behind' });
    expect(await ask()).toMatchObject({ id: 'goal:g1' });
    state.goals[0].progressLog = [{ id: 'prog-1', date: '2025-09-02', note: 'Finished it' }];
    expect(await ask()).toBeNull();
    // The evening of 2 September in Los Angeles is 3 September in UTC.
    state.videos.push(video('evening', '2025-09-03T03:00:00.000Z'));
    state.timezone = 'America/Los_Angeles';
    expect(await ask()).toBeNull();
  });

  it('asks an autobiography prompt only when that feature is on', async () => {
    state.prompts = [{ id: 'childhood-0', text: 'Your first home?' }];
    expect(await ask()).toBeNull();
    state.autobiography = true;
    expect(await ask()).toMatchObject({ id: 'autobiography:childhood-0', title: 'Your first home?', answers: [], link: { to: '/digital-twin/autobiography?prompt=childhood-0' } });
  });

  it('takes every answer back: a dropped idea or note is open again and is asked about once more', async () => {
    state.ideas = [{ id: 'i1', title: 'Lighthouse', oneLiner: 'A keeper counts ships', createdAt: old(1) }];
    state.catalog = [{ id: 'c1', name: 'Old note', payload: { summary: 'Words from years ago', status: 'done' }, createdAt: old(2) }];
    state.projects = [{ id: 'p1', name: 'Project', status: 'done', updatedAt: old(1) }];
    const first = await ask();
    await answer(first, 'drop');
    expect(await ask()).toBeNull();
    await answer(first, 'undo-drop');
    expect(await ask()).toEqual(first);
    await answerQuestion('idea:catalog.ingredient:c1', 'undo-drop');
    expect(state.catalog[0].payload).toEqual({ summary: 'Words from years ago' });
    await answerQuestion('project:p1', 'undo-done');
    expect(state.projects[0].status).toBe('active');
    await answerQuestion('match:i1:screenplay:w1', 'undo-link');
    await answerQuestion('match:i1:music-video:mv', 'undo-not-this');
    expect(state.undone).toEqual([['i1', 'work', 'w1'], ['i1', 'mv']]);
  });

  it('refuses an answer that does not belong to the question', async () => {
    await expect(answerQuestion('project:p1', 'link')).rejects.toMatchObject({ status: 400 });
    expect(await answerQuestion('project:gone', 'keep')).toBeNull();
  });
});
