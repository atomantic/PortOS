import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const store = vi.hoisted(() => ({ project: null, work: null, body: '', saves: 0 }));
const boardEdits = vi.hoisted(() => ({ updateScene: vi.fn(), deleteScene: vi.fn(), reorderProjectScenes: vi.fn() }));

vi.mock('../../services/musicVideo/requireProject.js', () => ({
  requireProject: async (id) => {
    if (store.project?.id !== id) throw Object.assign(new Error('Project not found'), { status: 404, code: 'NOT_FOUND' });
    return store.project;
  },
}));
vi.mock('../../services/musicVideo/projects/projects.js', () => ({
  mutateProjectRecord: async (_id, transform) => {
    const outcome = await transform(store.project);
    if (!outcome.skipPersist) store.project = outcome.project;
    return outcome;
  },
}));
vi.mock('../../services/musicVideo/projects/projectBoardEdits.js', () => boardEdits);
vi.mock('../../services/writersRoom/_shared.js', () => ({ queueWorkWrite: (_id, work) => work() }));
vi.mock('../../services/writersRoom/workManifest.js', () => ({
  getWork: async () => store.work,
  saveManifest: async (_id, manifest) => { store.work = manifest; store.saves += 1; },
}));
vi.mock('../../services/writersRoom/drafts.js', () => ({
  editActiveDraftBody: async (_id, draftId, edit) => {
    if (draftId !== store.work.activeDraftVersionId) return { status: 'inactive' };
    const next = edit(store.body);
    if (next === store.body) return { status: 'unchanged' };
    store.body = next;
    return { status: 'saved' };
  },
}));

const { default: routes } = await import('./projectReviews.js');
const { deps, onReviewAgentFinished, onReviewAgentSpawned } = await import('../../services/projectReview/projectReviewService.js');
const { projectReviewEvents } = await import('../../services/projectReview/projectReviewEvents.js');

const app = express();
app.use(express.json());
app.use('/api/project-reviews', routes);
app.use(errorMiddleware);

const providers = {
  claude: { id: 'claude', name: 'Claude Code', type: 'cli', enabled: true },
  api: { id: 'api', name: 'Some API', type: 'api', enabled: true },
};
let tasks;

beforeEach(() => {
  vi.clearAllMocks();
  store.project = { id: 'mv-1', name: 'Example Video', scenes: [{ sceneId: 's1' }, { sceneId: 's2' }] };
  store.work = { id: 'wr-1', title: 'Example Film', activeDraftVersionId: 'd1', drafts: [{ id: 'd1' }] };
  store.body = '[[SHOT one 2s | Wide]]\nA courier walks in.\n';
  store.saves = 0;
  tasks = [];
  deps.getProviderById = vi.fn(async (id) => providers[id] || null);
  deps.getActiveProvider = vi.fn(async () => providers.claude);
  deps.addTask = vi.fn(async (task) => { const stored = { ...task, id: `task-${tasks.length + 1}`, status: 'pending' }; tasks.push(stored); return stored; });
  deps.getTaskById = vi.fn(async (id) => tasks.find((task) => task.id === id) || null);
  deps.deleteTask = vi.fn(async () => ({}));
  deps.killAgent = vi.fn(async () => ({ success: true }));
});

const base = '/api/project-reviews/music-video/mv-1';
const report = (path, body) => request(app).post(`${path}/report`).send(body);

describe('director review routes', () => {
  it('queues a review agent on the picked provider and stores the exact prompt it sent', async () => {
    const changed = vi.fn();
    projectReviewEvents.on('changed', changed);
    const res = await request(app).post(base).send({ mode: 'review', providerId: 'claude', model: 'opus', effort: 'high', note: 'Tighten the chorus' });
    projectReviewEvents.off('changed', changed);
    expect(res.status).toBe(202);
    const { review } = res.body;
    expect(review).toMatchObject({ mode: 'review', status: 'queued', providerId: 'claude', model: 'opus', effort: 'high', taskId: 'task-1' });
    const [task] = tasks;
    expect(task).toMatchObject({ provider: 'claude', model: 'opus', effort: 'high', useWorktree: false, noCodeOutput: true });
    expect(task.metadata.projectReview).toEqual({ kind: 'music-video', targetId: 'mv-1', reviewId: review.id, mode: 'review' });
    expect(task.description).toBe(review.prompt);
    expect(review.prompt).toContain('"Tighten the chorus"');
    expect(review.prompt).toContain(`/api/project-reviews/music-video/mv-1/${review.id}/report`);
    expect(review.prompt).toContain('change nothing in the project');
    expect(changed).toHaveBeenCalledWith({ kind: 'music-video', targetId: 'mv-1', reviewId: review.id });
    const list = await request(app).get(base);
    expect(list.body).toMatchObject({ name: 'Example Video', reviews: [{ id: review.id }] });
    // A second review while one runs is refused, before any agent is queued.
    expect((await request(app).post(base).send({ mode: 'review' })).status).toBe(409);
    expect(tasks).toHaveLength(1);
  });

  it('refuses a direct API provider, which has no tools to read the project', async () => {
    const res = await request(app).post(base).send({ mode: 'review', providerId: 'api' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('DIRECTOR_REVIEW_NEEDS_AGENT');
    expect(tasks).toHaveLength(0);
    expect(store.project.directorReviews).toBeUndefined();
  });

  it('takes the report, applies an accepted edit, and hands the rest to an action agent', async () => {
    const { review } = (await request(app).post(base).send({ mode: 'review' })).body;
    const path = `${base}/${review.id}`;
    expect((await report(path, { findings: [{ area: 'shots', severity: 'high', title: 'T', recommendation: 'R', edit: { type: 'bogus' } }] })).status).toBe(400);
    const posted = await report(path, {
      summary: 'Good bones; the middle drags.',
      findings: [
        { area: 'prompts', severity: 'high', title: 'Vague clip prompt', recommendation: 'Name the action', edit: { type: 'shot-text', sceneId: 's1', field: 'prompt', value: 'She turns toward the window.' } },
        { area: 'edit', severity: 'medium', title: 'Recut the bridge', recommendation: 'Cut on the downbeat' },
      ],
      links: [{ kind: 'issue', url: 'https://github.com/example/repo/issues/1', title: 'Broken step' }],
    });
    expect(posted.status).toBe(200);
    expect(posted.body.review).toMatchObject({ status: 'reported', findings: [{ id: 'f1', status: 'open' }, { id: 'f2', status: 'open' }] });
    expect((await report(path, { summary: 'again' })).status).toBe(409);

    const accepted = await request(app).post(`${path}/findings/f1`).send({ decision: 'accept' });
    expect(accepted.status).toBe(200);
    expect(boardEdits.updateScene).toHaveBeenCalledWith('mv-1', 's1', { prompt: 'She turns toward the window.' });
    expect(accepted.body.finding.status).toBe('applied');
    const noEdit = await request(app).post(`${path}/findings/f2`).send({ decision: 'accept' });
    expect(noEdit.status).toBe(409);
    expect(noEdit.body.code).toBe('FINDING_NEEDS_AGENT');

    const applied = await request(app).post(`${path}/apply`).send({ findingIds: ['f2'], providerId: 'claude' });
    expect(applied.status).toBe(202);
    const action = applied.body.review;
    expect(action).toMatchObject({ mode: 'action', sourceReviewId: review.id, findingIds: ['f2'] });
    expect(tasks[1]).toMatchObject({ useWorktree: true, openPR: true, noCodeOutput: false });
    expect(action.prompt).toContain('Recut the bridge');
    const source = () => store.project.directorReviews.find((entry) => entry.id === review.id);
    expect(source().findings[1].status).toBe('queued');

    // The agent stops without reporting, then Chief of Staff retries the same task and it reports.
    await onReviewAgentSpawned({ taskId: 'task-2' });
    await onReviewAgentFinished({ taskId: 'task-2', result: { error: 'exited 1' } });
    expect(store.project.directorReviews.find((entry) => entry.id === action.id)).toMatchObject({ status: 'failed', error: 'exited 1' });
    expect(source().findings[1].status).toBe('open');
    await onReviewAgentSpawned({ taskId: 'task-2' });
    const done = await report(`${base}/${action.id}`, {
      summary: 'Recut the bridge.', changes: [{ title: 'Moved the cut' }], findingResults: [{ id: 'f2', status: 'applied', note: 'Cut on bar 33' }],
    });
    expect(done.body.review).toMatchObject({ status: 'reported', changes: [{ title: 'Moved the cut' }] });
    expect(done.body.review.error).toBeUndefined();
    expect(source().findings[1]).toMatchObject({ status: 'applied', resolution: 'Cut on bar 33' });
  });

  it('applies an accepted script edit to a film only when the passage is still there once', async () => {
    const film = '/api/project-reviews/film/wr-1';
    const { review } = (await request(app).post(film).send({ mode: 'review' })).body;
    expect(review.prompt).toContain('GET /api/writers-room/works/wr-1');
    expect(store.work.directorReviews).toHaveLength(1);
    await report(`${film}/${review.id}`, { findings: [
      { area: 'script', severity: 'high', title: 'Show it', recommendation: 'R', edit: { type: 'script-replace', find: 'A courier walks in.', replace: 'A courier shoulders the door open.' } },
      { area: 'script', severity: 'low', title: 'Gone', recommendation: 'R', edit: { type: 'script-replace', find: 'Not in the script', replace: 'x' } },
    ] });
    expect((await request(app).post(`${film}/${review.id}/findings/f1`).send({ decision: 'accept' })).status).toBe(200);
    expect(store.body).toContain('A courier shoulders the door open.');
    const stale = await request(app).post(`${film}/${review.id}/findings/f2`).send({ decision: 'accept' });
    expect(stale.body.code).toBe('DIRECTOR_REVIEW_EDIT_STALE');
    expect((await request(app).post(`${film}/${review.id}/findings/f2`).send({ decision: 'dismiss' })).body.finding.status).toBe('dismissed');
    expect((await request(app).post(`${film}/${review.id}/findings/f2`).send({ decision: 'reopen' })).body.finding.status).toBe('open');
  });

  it('cancels a queued run and removes its task, and refuses a late report', async () => {
    const { review } = (await request(app).post(base).send({ mode: 'action' })).body;
    const res = await request(app).post(`${base}/${review.id}/cancel`).send({});
    expect(res.body).toMatchObject({ review: { status: 'canceled' } });
    expect(deps.deleteTask).toHaveBeenCalledWith('task-1', 'user');
    expect((await report(`${base}/${review.id}`, { summary: 'late' })).status).toBe(409);
    await onReviewAgentFinished({ taskId: 'task-1' });
    expect(store.project.directorReviews[0].status).toBe('canceled');
  });

  it('keeps a canceled running agent run busy until its agent has ended', async () => {
    const { review } = (await request(app).post(base).send({ mode: 'review' })).body;
    await report(`${base}/${review.id}`, { findings: [{ area: 'edit', severity: 'medium', title: 'Recut', recommendation: 'R' }] });
    const action = (await request(app).post(`${base}/${review.id}/apply`).send({ findingIds: ['f1'] })).body.review;
    tasks[1].status = 'in_progress';
    await onReviewAgentSpawned({ id: 'agent-7', taskId: 'task-2' });
    const res = await request(app).post(`${base}/${action.id}/cancel`).send({});
    expect(res.body.review).toMatchObject({ status: 'stopping', agentId: 'agent-7' });
    expect(deps.killAgent).toHaveBeenCalledWith('agent-7');
    const source = () => store.project.directorReviews.find((entry) => entry.id === review.id);
    // Still the agent's: its finding stays queued, no second pass on it, no report.
    expect(source().findings[0].status).toBe('queued');
    expect((await request(app).post(`${base}/${review.id}/apply`).send({ findingIds: ['f1'] })).status).toBe(409);
    expect((await report(`${base}/${action.id}`, { summary: 'late' })).status).toBe(409);
    await onReviewAgentFinished({ id: 'agent-7', taskId: 'task-2' });
    expect(store.project.directorReviews.find((entry) => entry.id === action.id).status).toBe('canceled');
    expect(source().findings[0].status).toBe('open');
  });

  it('stops an agent that a canceled pending run started in between', async () => {
    const { review } = (await request(app).post(base).send({ mode: 'action' })).body;
    // Chief of Staff claimed the task between the status read and the delete.
    deps.deleteTask = vi.fn(async () => ({ error: 'Task not found' }));
    const res = await request(app).post(`${base}/${review.id}/cancel`).send({});
    expect(res.body.review.status).toBe('stopping');
    expect((await request(app).post(base).send({ mode: 'action' })).status).toBe(409);
    await onReviewAgentSpawned({ id: 'agent-9', taskId: 'task-1' });
    expect(deps.killAgent).toHaveBeenCalledWith('agent-9');
    expect(store.project.directorReviews[0]).toMatchObject({ status: 'stopping', agentId: 'agent-9' });
    // A missed end (a restart) is settled by asking again once the task is no longer running.
    tasks[0].status = 'failed';
    expect((await request(app).post(`${base}/${review.id}/cancel`).send({})).body.review.status).toBe('canceled');
  });

  it('stays stopping when the task lookup fails, and still stops the known agent', async () => {
    const { review } = (await request(app).post(base).send({ mode: 'action' })).body;
    tasks[0].status = 'in_progress';
    await onReviewAgentSpawned({ id: 'agent-3', taskId: 'task-1' });
    deps.getTaskById = vi.fn(async () => { throw new Error('read failed'); });
    const res = await request(app).post(`${base}/${review.id}/cancel`).send({});
    expect(res.body.review.status).toBe('stopping');
    expect(deps.killAgent).toHaveBeenCalledWith('agent-3');
    expect(store.project.directorReviews[0].status).toBe('stopping');
  });

  it('allows paid renders only when the director opts in for that run', async () => {
    store.project.imageProvider = 'paid-renderer';
    const plain = (await request(app).post(base).send({ mode: 'action' })).body.review;
    expect(plain.paidRenders).toBe(false);
    expect(plain.prompt).toContain('Paid renders: not allowed in this run');
    expect(plain.prompt).toContain('even when the project used a per-credit renderer before');
    await request(app).post(`${base}/${plain.id}/cancel`).send({});
    const paid = (await request(app).post(base).send({ mode: 'action', paidRenders: true })).body.review;
    expect(paid.paidRenders).toBe(true);
    expect(paid.prompt).toContain('the director allowed per-credit renderers for this run');
  });

  it('validates the kind and ids', async () => {
    expect((await request(app).get('/api/project-reviews/novel/x')).status).toBe(400);
    expect((await request(app).post(`${base}/not-a-review/cancel`).send({})).status).toBe(400);
  });
});
