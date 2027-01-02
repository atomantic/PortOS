import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../../lib/testHelper.js';
import { filmLookPreset } from '../../lib/film/filmLook.js';
import { isHostControlRoute } from '../../lib/hostControlRoutes.js';

const ROOT = () => lazyTempDataRoot('project-review-route-test-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
const store = vi.hoisted(() => ({ project: null }));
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

// Films use the real file store, so a stale or refused edit is checked against what was saved.
const { createWork, getWorkWithBody, patchDraftFinishing, saveDraftBody, setActiveDraft, snapshotDraft } = await import('../../services/writersRoom/local.js');
const { writersRoomEvents } = await import('../../services/writersRoomEvents.js');
const { default: routes } = await import('./projectReviews.js');
const { default: shotCodeRoutes } = await import('../musicVideoShotCode.js');
const { deps, onReviewAgentFinished, onReviewAgentSpawned } = await import('../../services/projectReview/projectReviewService.js');
const { projectReviewEvents } = await import('../../services/projectReview/projectReviewEvents.js');
const { musicVideoEvents } = await import('../../services/musicVideo/events.js');

const app = express();
app.use(express.json());
app.use('/api/project-reviews', routes);
app.use('/api/music-video', shotCodeRoutes);
app.use(errorMiddleware);

const providers = {
  claude: { id: 'claude', name: 'Claude Code', type: 'cli', enabled: true },
  api: { id: 'api', name: 'Some API', type: 'api', enabled: true },
};
let tasks;
const codeFile = (path) => join(ROOT(), 'music-video', 'mv-1', 'code', path);
const writeCode = (path, text) => { mkdirSync(dirname(codeFile(path)), { recursive: true }); writeFileSync(codeFile(path), text); };

afterAll(() => cleanupTempDataRoots());

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(codeFile(''), { recursive: true, force: true });
  store.project = { id: 'mv-1', name: 'Example Video', scenes: [{ sceneId: 's1' }, { sceneId: 's2' }] };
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

const SCRIPT = 'INT. HALL - DAY\n\n[[SHOT one 2s | Wide]]\nA courier walks in.\n\n[[SHOT two 3s | Close]]\nShe looks up.\n';

/** A saved film: its review path, its active version as stored, and what an editor saves on it. */
async function newFilm(shots = null) {
  const { id } = await createWork({ title: 'Example Film', kind: 'screenplay', body: SCRIPT });
  const read = async () => {
    const { manifest, body } = await getWorkWithBody(id);
    const draft = manifest.drafts.find((entry) => entry.id === manifest.activeDraftVersionId);
    return { body, draftId: draft.id, updatedAt: manifest.updatedAt, finishing: draft.finishing, shots: draft.finishing?.shots ?? {}, reviews: manifest.directorReviews };
  };
  const change = async (patch) => patchDraftFinishing(id, (await read()).draftId, { shots: patch });
  if (shots) await change(shots);
  return { id, path: `/api/project-reviews/film/${id}`, read, change };
}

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
    const { id, path: film, read } = await newFilm();
    const { review } = (await request(app).post(film).send({ mode: 'review' })).body;
    expect(review.prompt).toContain(`GET /api/writers-room/works/${id}`);
    expect((await read()).reviews).toHaveLength(1);
    await report(`${film}/${review.id}`, { findings: [
      { area: 'script', severity: 'high', title: 'Show it', recommendation: 'R', edit: { type: 'script-replace', find: 'A courier walks in.', replace: 'A courier shoulders the door open.' } },
      { area: 'script', severity: 'low', title: 'Gone', recommendation: 'R', edit: { type: 'script-replace', find: 'Not in the script', replace: 'x' } },
    ] });
    expect((await request(app).post(`${film}/${review.id}/findings/f1`).send({ decision: 'accept' })).status).toBe(200);
    expect((await read()).body).toContain('A courier shoulders the door open.');
    const stale = await request(app).post(`${film}/${review.id}/findings/f2`).send({ decision: 'accept' });
    expect(stale.body.code).toBe('DIRECTOR_REVIEW_EDIT_STALE');
    expect((await request(app).post(`${film}/${review.id}/findings/f2`).send({ decision: 'dismiss' })).body.finding.status).toBe('dismissed');
    expect((await request(app).post(`${film}/${review.id}/findings/f2`).send({ decision: 'reopen' })).body.finding.status).toBe('open');
  });

  describe('of a film\'s shot settings', () => {
    const idea = (shotId, set, more = {}) => ({
      area: 'pacing', severity: 'medium', title: 'An idea', recommendation: 'R', edit: { type: 'shot-settings', shotId, set }, ...more,
    });
    const suggest = (film, ...findings) => request(app).post(`${film.path}/suggestions`).send({ findings });
    const accept = (film, review, id = 'f1') => request(app).post(`${film.path}/${review.id}/findings/${id}`).send({ decision: 'accept' });

    it('stores what a reported change replaces, and Accept changes only those fields of that shot', async () => {
      const film = await newFilm({ one: { speedFps: 12, mirror: true, prompt: 'Fog', wipeIn: { style: 'iris', lengthSec: 0.5 } }, two: { clipVolume: 1 } });
      const { review } = (await request(app).post(film.path).send({ mode: 'review' })).body;
      expect(review.prompt).toContain('"type":"shot-settings"');
      const posted = await report(`${film.path}/${review.id}`, {
        findings: [idea('one', { speedFps: -12, clipStartSec: 1, mirror: null, wipeIn: { lengthSec: 0.25, style: 'iris' }, filmLook: { preset: 'vhs' } })],
      });
      expect(posted.status).toBe(200);
      const { edit } = posted.body.review.findings[0];
      expect(edit.before).toEqual({ speedFps: 12, clipStartSec: null, mirror: true, wipeIn: { style: 'iris', lengthSec: 0.5 }, filmLook: null });
      // A look sent by preset name is kept with that preset's values, as the finishing save stores it.
      expect(edit.set).toMatchObject({ speedFps: -12, clipStartSec: 1, mirror: null, filmLook: filmLookPreset('vhs') });
      expect((await film.read()).shots.one).toMatchObject({ speedFps: 12, mirror: true });

      const changed = vi.fn();
      writersRoomEvents.on('work-changed', changed);
      const accepted = await accept(film, review);
      writersRoomEvents.off('work-changed', changed);
      expect(accepted.body.finding.status).toBe('applied');
      const { shots, draftId } = await film.read();
      expect(shots).toEqual({
        one: { speedFps: -12, clipStartSec: 1, prompt: 'Fog', wipeIn: { style: 'iris', lengthSec: 0.25 }, filmLook: filmLookPreset('vhs') },
        two: { clipVolume: 1 },
      });
      // What an open Film page listens to.
      expect(changed).toHaveBeenCalledWith({ workId: film.id, draftId, part: 'finishing' });
    });

    it.each([
      ['a shot that is not in the script', idea('three', { speedFps: -12 }), 'findings.0.edit.shotId', 'There is no shot `three`.'],
      ['a shot number', idea('2', { speedFps: -12 }), 'findings.0.edit.shotId', 'Shot number 2 is `two`.'],
      ['a value out of range', idea('one', { speedFps: 100 }), 'findings.0.edit.set.speedFps', '48'],
      ['a prompt', idea('one', { prompt: 'Brighter' }), 'findings.0.edit.set', 'prompt'],
      ['a render input', idea('one', { camera: null }), 'findings.0.edit.set', 'camera'],
      ['a misspelled key in an effect', idea('one', { wipeIn: { style: 'iris', lenghtSec: 1 } }), 'findings.0.edit.set.wipeIn', 'lenghtSec'],
      ['title code', idea('one', { textEffect: { text: 'Now', design: null } }), 'findings.0.edit.set.textEffect', 'design'],
      ['no setting', idea('one', {}), 'findings.0.edit.set', 'at least one'],
      ['a field the shot already has', idea('one', { mirror: true }), 'findings.0.edit.set.mirror', 'changes nothing'],
      ['a field that was never set', idea('one', { reverse: null }), 'findings.0.edit.set.reverse', 'changes nothing'],
      ['a position without its transition', idea('one', { transitionInPlacement: { y: -25, height: 50 } }), 'findings.0.edit.set.transitionInPlacement', 'transitionIn'],
      ['a text change on a shot without text', idea('one', { textEffect: { size: 120 } }), 'findings.0.edit.set.textEffect.text', 'no text yet'],
      ['a text window that never shows', idea('one', { textEffect: { text: 'Now', startSec: 2, endSec: 1 } }), 'findings.0.edit.set.textEffect.endSec', 'after startSec'],
      ['values it claims were there', { ...idea('one', { speedFps: -12 }), edit: { ...idea('one', { speedFps: -12 }).edit, before: {} } }, 'findings.0.edit', 'before'],
    ])('refuses %s when it is filed, and says where', async (_name, finding, path, message) => {
      const film = await newFilm({ one: { mirror: true } });
      const res = await suggest(film, finding);
      expect(res.status).toBe(400);
      expect(res.body.context.details).toContainEqual({ path, message: expect.stringContaining(message) });
      expect((await film.read()).reviews).toBeUndefined();
    });

    it('refuses Accept when a field changed since, and leaves the film as it is', async () => {
      const film = await newFilm({ one: { glitches: [{ atSec: 1, style: 'camera-flash', strength: 0.5 }] } });
      const { review } = (await suggest(film,
        idea('one', { speedFps: -12 }), idea('one', { speedFps: -6 }), idea('one', { glitches: null }), idea('one', { clipStartSec: 1 }), idea('two', { mirror: true }))).body;
      // The same glitch saved again with its keys in another order is not a change.
      await film.change({ one: { glitches: [{ strength: 0.5, style: 'camera-flash', atSec: 1 }] }, two: { mirror: true } });
      // Two ideas for different fields of one shot both fit. The second for the same field does not.
      for (const id of ['f1', 'f3', 'f4']) expect((await accept(film, review, id)).status, id).toBe(200);
      const before = await film.read();
      expect(before.shots).toEqual({ one: { speedFps: -12, clipStartSec: 1 }, two: { mirror: true } });
      for (const id of ['f2', 'f5']) {
        const stale = await accept(film, review, id);
        expect([stale.status, stale.body.code], id).toEqual([409, 'DIRECTOR_REVIEW_EDIT_STALE']);
      }
      const after = await film.read();
      expect({ ...after, reviews: null }).toEqual({ ...before, reviews: null });
      expect(after.reviews[0].findings.map((finding) => finding.status)).toEqual(['applied', 'open', 'applied', 'applied', 'open']);
    });

    it('applies to the version that is active at Accept, as a script edit does, while the shot is still in it', async () => {
      const film = await newFilm({ one: { mirror: true } });
      const { draftId: first } = await film.read();
      const { review } = (await suggest(film, idea('one', { speedFps: -12 }), idea('two', { speedFps: 24 }))).body;
      await snapshotDraft(film.id, { label: 'Second' });
      expect((await accept(film, review)).status).toBe(200);
      expect((await film.read()).shots.one).toEqual({ mirror: true, speedFps: -12 });
      await saveDraftBody(film.id, SCRIPT.replace('[[SHOT two', '[[SHOT later'));
      expect((await accept(film, review, 'f2')).body).toMatchObject({ code: 'DIRECTOR_REVIEW_EDIT_STALE', error: 'Shot two is no longer in the script.' });
      await setActiveDraft(film.id, first);
      expect((await film.read()).shots.one).toEqual({ mirror: true });
    });

    it('keeps a designed title through a change of its words, and its code out of the review', async () => {
      const code = 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }';
      const design = { active: 'v1', versions: [{ id: 'v1', code }] };
      const film = await newFilm({ one: { textEffect: { text: 'Harbor Days', position: 'center', design } } });
      const { review } = (await suggest(film, idea('one', { textEffect: { text: 'Harbor Nights' } }), idea('one', { textEffect: null }))).body;
      expect(JSON.stringify(review)).not.toContain('fillText');
      expect(review.findings[0].edit).toMatchObject({
        before: { textEffect: { text: 'Harbor Days', design: { active: 'v1' } } }, set: { textEffect: { text: 'Harbor Nights', position: 'center', design: { active: 'v1' } } },
      });
      expect((await accept(film, review)).status).toBe(200);
      expect((await film.read()).shots.one.textEffect).toMatchObject({ text: 'Harbor Nights', position: 'center', design });
      expect((await accept(film, review, 'f2')).body.code).toBe('DIRECTOR_REVIEW_EDIT_STALE');
    });
  });

  describe('suggestions of an outside session', () => {
    const idea = { area: 'pacing', severity: 'low', title: 'Slower', recommendation: 'Half speed', edit: { type: 'shot-settings', shotId: 'one', set: { speedFps: -12 } } };

    it('are kept as a finished review, with no agent, no model and no change to the film', async () => {
      const film = await newFilm({ one: { mirror: true } });
      const running = (await request(app).post(film.path).send({ mode: 'review' })).body.review;
      const before = await film.read();
      vi.clearAllMocks();
      const changed = vi.fn();
      const filmChanged = vi.fn();
      projectReviewEvents.on('changed', changed);
      writersRoomEvents.on('work-changed', filmChanged);
      const res = await request(app).post(`${film.path}/suggestions`).send({ summary: 'One idea.', findings: [idea] });
      projectReviewEvents.off('changed', changed);
      writersRoomEvents.off('work-changed', filmChanged);

      expect(res.status).toBe(201);
      const { review } = res.body;
      expect(review).toMatchObject({ mode: 'review', status: 'reported', origin: 'session', taskId: null, prompt: '', summary: 'One idea.', findings: [{ id: 'f1', status: 'open' }] });
      expect(changed).toHaveBeenCalledWith({ kind: 'film', targetId: film.id, reviewId: review.id });
      for (const name of ['addTask', 'getProviderById', 'getActiveProvider']) expect(deps[name], name).not.toHaveBeenCalled();
      expect(filmChanged).not.toHaveBeenCalled();
      const after = await film.read();
      expect({ ...after, reviews: null }).toEqual({ ...before, reviews: null });
      // It does not wait for the running review, and leaves it running.
      expect((await request(app).get(film.path)).body.reviews.map(({ id, status }) => [id, status])).toEqual([[review.id, 'reported'], [running.id, 'queued']]);
    });

    it('take findings and a summary only, for a project that is there', async () => {
      const film = await newFilm();
      const send = (path, body) => request(app).post(`${path}/suggestions`).send(body);
      expect((await send(film.path, {})).status).toBe(400);
      expect((await send(film.path, { summary: 'Done', changes: [{ title: 'Moved a cut' }] })).status).toBe(400);
      expect((await send(film.path, { findings: Array.from({ length: 31 }, () => idea) })).status).toBe(400);
      expect((await send('/api/project-reviews/film/wr-work-00000000', { findings: [idea] })).status).toBe(404);
      expect((await film.read()).reviews).toBeUndefined();
      // A peer, or a caller without host control, is refused like on every /api write.
      expect(isHostControlRoute('POST', `${film.path}/suggestions`)).toBe(true);
    });

    it('never push out a review the director asked for', async () => {
      const film = await newFilm();
      const { review } = (await request(app).post(film.path).send({ mode: 'review' })).body;
      await report(`${film.path}/${review.id}`, { summary: 'Strong opening.' });
      for (let i = 0; i < 8; i += 1) expect((await request(app).post(`${film.path}/suggestions`).send({ summary: `Idea ${i}` })).status).toBe(201);
      const { reviews } = await film.read();
      expect(reviews.map(({ summary }) => summary)).toEqual(['Idea 7', 'Idea 6', 'Idea 5', 'Idea 4', 'Idea 3', 'Idea 2', 'Strong opening.']);
    });

    it('work for a music video with its own edits, which shot settings are not one of', async () => {
      const edit = { type: 'shot-text', sceneId: 's1', field: 'prompt', value: 'She turns.' };
      const { review } = (await request(app).post(`${base}/suggestions`).send({ findings: [{ ...idea, edit }] })).body;
      expect((await request(app).post(`${base}/${review.id}/findings/f1`).send({ decision: 'accept' })).status).toBe(200);
      expect(boardEdits.updateScene).toHaveBeenCalledWith('mv-1', 's1', { prompt: 'She turns.' });
      expect((await request(app).post(`${base}/suggestions`).send({ findings: [idea] })).status).toBe(400);
      expect(tasks).toHaveLength(0);
    });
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

  it('never lets an action agent queue a paid render, even on a project that used one', async () => {
    store.project.imageProvider = 'paid-renderer';
    expect((await request(app).post(base).send({ mode: 'action', paidRenders: true })).status).toBe(400);
    const { review } = (await request(app).post(base).send({ mode: 'action' })).body;
    expect(review.prompt).toContain('Paid renders: never');
    expect(review.prompt).toContain('even when the project used a per-credit renderer before');
  });

  describe('of the code behind the shots', () => {
    const shot = { type: 'code', sceneId: 's1' };
    const start = async (body) => (await request(app).post(base).send({ mode: 'review', ...body })).body.review;
    const settled = (id, scope) => ({ id, mode: 'review', status: 'reported', findings: [], ...(scope ? { scope } : {}) });

    beforeEach(() => {
      store.project.scenes = [
        { sceneId: 's1', label: 'First stone', visualIntent: 'A stone falls into the water', code: { files: ['scenes/s1/'], run: 'python scenes/s1/shot.py', note: null } },
        { sceneId: 's2', label: 'Second stone', code: null },
      ];
      writeCode('scenes/s1/shot.py', 'seed = 1\nwave(seed)\nwave(2)\n');
      writeCode('engine/ink.py', 'line = 3\n');
    });

    it('tells the agent which shot, where its code is and that it changes nothing, one run per shot', async () => {
      const review = await start({ scope: shot });
      expect(review.scope).toEqual(shot);
      for (const text of ['Code review of music video "Example Video"', 'A stone falls into the water', 'python scenes/s1/shot.py', 'Code draws 1 of the shots: 2 files',
        '/api/music-video/mv-1/shot-code?sceneId=', 'change nothing in the project or its code', '"type":"code-replace"']) expect(review.prompt).toContain(text);
      expect(review.prompt).not.toContain('"type":"remove-shot"');
      expect(tasks[0]).toMatchObject({ description: review.prompt, useWorktree: false, noCodeOutput: true });
      expect((await request(app).post(base).send({ mode: 'review', scope: shot })).body.code).toBe('DIRECTOR_REVIEW_RUNNING');
      // Reviews of all the code and of the whole video look at something else, so they can run beside it.
      expect((await start({ scope: { type: 'code' } })).prompt).not.toContain('The shot (data)');
      expect((await start({})).prompt).toContain('When a picture drawn by code is weak, find the lines that cause it');
      // Agents that edit take turns.
      await start({ mode: 'action', scope: shot });
      expect((await request(app).post(base).send({ mode: 'action' })).status).toBe(409);
      expect(tasks).toHaveLength(4);
    });

    it('writes an accepted change into the file, only while its text is there exactly once', async () => {
      const changed = vi.fn();
      musicVideoEvents.on('shot-code', changed);
      const review = await start({ scope: shot });
      const path = `${base}/${review.id}`;
      const finding = (title, edit) => ({ area: 'code', severity: 'high', title, recommendation: 'R', where: 'scenes/s1/shot.py:1', edit: { type: 'code-replace', path: 'scenes/s1/shot.py', ...edit } });
      expect((await report(path, { findings: [finding('Outside', { path: '../secret.py', find: 'a', replace: 'b' })] })).status).toBe(400);
      expect((await report(path, { findings: [
        finding('Another seed', { find: 'seed = 1', replace: 'seed = 7 # $& $1' }), finding('Gone', { find: 'seed = 1', replace: 'seed = 8' }),
        finding('Twice', { find: 'wave(', replace: 'ripple(' }), finding('No such file', { path: 'scenes/s1/gone.py', find: 'a', replace: 'b' }),
      ] })).status).toBe(200);
      const accept = async (id) => (await request(app).post(`${path}/findings/${id}`).send({ decision: 'accept' })).body;
      expect((await accept('f1')).finding.status).toBe('applied');
      expect(readFileSync(codeFile('scenes/s1/shot.py'), 'utf8')).toBe('seed = 7 # $& $1\nwave(seed)\nwave(2)\n');
      expect(changed).toHaveBeenCalledWith({ projectId: 'mv-1' });
      expect((await accept('f2')).code).toBe('DIRECTOR_REVIEW_EDIT_STALE');
      expect((await accept('f3')).code).toBe('DIRECTOR_REVIEW_EDIT_AMBIGUOUS');
      expect((await accept('f4')).code).toBe('NOT_FOUND');
      expect(changed).toHaveBeenCalledTimes(1);
      musicVideoEvents.off('shot-code', changed);

      const action = (await request(app).post(`${path}/apply`).send({ findingIds: ['f3'] })).body.review;
      expect(action).toMatchObject({ mode: 'action', scope: shot, sourceReviewId: review.id });
      expect(action.prompt).toContain('list in the report which shots have to be drawn again');
      // What it changes goes into a new version, so the director can go back.
      expect(action.prompt).toContain('POST /api/music-video/mv-1/scenes/<sceneId>/code/versions');
      expect(action.prompt).not.toContain('render new stills');
    });

    it('never lets an agent run the code, also when it was uploaded into a project made here', async () => {
      const form = new FormData();
      form.append('path', 'scenes/s1/setup.sh');
      form.append('file', new Blob(['touch ran\n']), 'setup.sh');
      const server = await startLoopbackServer(app);
      const uploaded = await fetch(`http://127.0.0.1:${server.address().port}/api/music-video/mv-1/shot-code/files`, { method: 'POST', body: form })
        .finally(() => closeLoopbackServer(server));
      expect(uploaded.ok).toBe(true);
      store.project.scenes[0].code.run = 'sh scenes/s1/setup.sh && python scenes/s1/shot.py';
      for (const importedCodeInert of [undefined, true]) {
        for (const mode of ['review', 'action']) {
          for (const scope of [shot, { type: 'code' }, undefined]) {
            Object.assign(store.project, { importedCodeInert, directorReviews: [] });
            const { prompt } = await start({ mode, scope });
            expect(prompt).toContain('Never run this code: not `code.run`');
            expect(prompt).toContain('Never have PortOS draw a shot from it either');
            // Named twice: what it is, and that it is never run.
            expect(prompt.match(/`code\.run`/g)).toHaveLength(2);
            expect(prompt).not.toMatch(/\b(you may|then) (run|draw)\b|own commands/i);
          }
        }
      }
    });

    it('starts no agent when there is no such code', async () => {
      const refused = async (body, path = base) => { const res = await request(app).post(path).send({ mode: 'review', ...body }); return [res.status, res.body.code]; };
      expect(await refused({ scope: { type: 'code', sceneId: 's2' } })).toEqual([409, 'MUSIC_VIDEO_CODE_MISSING']);
      expect(await refused({ scope: { type: 'code', sceneId: 'gone' } })).toEqual([404, 'NOT_FOUND']);
      expect(await refused({ scope: { type: 'code' } }, (await newFilm()).path)).toEqual([400, 'VALIDATION_ERROR']);
      expect(await refused({ scope: { type: 'song' } })).toEqual([400, 'VALIDATION_ERROR']);
      expect(tasks).toHaveLength(0);
      rmSync(codeFile(''), { recursive: true });
      expect(await refused({ scope: { type: 'code' } })).toEqual([409, 'MUSIC_VIDEO_CODE_MISSING']);
      expect((await start({})).prompt).not.toContain('code-replace');
    });

    it('keeps the reviews of the whole video when many shots are reviewed', async () => {
      store.project.directorReviews = [
        ...Array.from({ length: 30 }, (_, i) => settled(`code-${i}`, { type: 'code', sceneId: `x${i}` })), ...Array.from({ length: 8 }, (_, i) => settled(`whole-${i}`)),
      ];
      const review = await start({ scope: shot });
      const kept = store.project.directorReviews.map((entry) => entry.id);
      expect(kept.slice(0, 2)).toEqual([review.id, 'code-0']);
      expect(kept.filter((id) => id.startsWith('code-'))).toHaveLength(23);
      expect(kept.filter((id) => id.startsWith('whole-'))).toEqual(['whole-0', 'whole-1', 'whole-2', 'whole-3', 'whole-4', 'whole-5']);
    });
  });

  it('validates the kind and ids', async () => {
    expect((await request(app).get('/api/project-reviews/novel/x')).status).toBe(400);
    expect((await request(app).post(`${base}/not-a-review/cancel`).send({})).status).toBe(400);
  });
});
