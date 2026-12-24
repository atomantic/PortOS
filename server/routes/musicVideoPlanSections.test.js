/**
 * AI Plan "Replace" by section (#24589), through the real router, planner and
 * file-backed project store: only the chosen section's shots are re-planned
 * and prompted, a locked shot there keeps its prompt and still, the rest of
 * the board is untouched, and the re-plan is one Undo away.
 */
import { it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-plan-sections-');
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
const author = vi.hoisted(() => ({ prompts: [], reply: null }));
vi.mock('../services/musicVideo/llmRoute.js', async (original) => ({
  ...await original(),
  resolveMusicVideoLlm: async () => ({ provider: { id: 'fixture-author', type: 'api', enabled: true }, selectedModel: 'fixture-model', route: null }),
}));
vi.mock('../services/promptRunner.js', async (original) => ({
  ...await original(),
  runPromptThroughProvider: async ({ prompt }) => {
    author.prompts.push(prompt);
    if (author.reply) await author.reply;
    const count = (prompt.match(/absolute time: /g) || []).length;
    return { text: JSON.stringify(Array.from({ length: count }, (_, index) => ({ index, framePrompt: `Planned frame ${index}`, prompt: `Planned motion ${index}` }))) };
  },
}));

const { default: router } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { clearBoardUndo } = await import('../services/musicVideo/boardUndo.js');
const { productionReviewBasis, shotLocks } = await import('../services/musicVideo/productionReview.js');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.portosAuthContext = { enabled: false }; next(); });
app.use('/api/music-video', router);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

const SECTIONS = [
  { label: 'Intro', startSec: 0, endSec: 8, energy: 0.3 },
  { label: 'Verse', startSec: 8, endSec: 16, energy: 0.5 },
  { label: 'Chorus', startSec: 16, endSec: 24, energy: 0.9 },
  { label: 'Outro', startSec: 24, endSec: 32, energy: 0.4 },
];
const BEATS = Array.from({ length: 65 }, (_, i) => i * 0.5);
const SPANS = [[0, 4], [4, 8], [8, 12], [12, 16], [16, 20], [24, 28], [28, 32]];
const LOCKED_SPAN = [20, 24];
const inChorus = (scene) => (scene.startSec + scene.endSec) / 2 >= 16 && (scene.startSec + scene.endSec) / 2 < 24;
const withoutOrder = ({ order: _order, ...scene }) => scene;

let project;
let locked;
const plan = (body) => request(app).post(`/api/music-video/${project.id}/plan`).send(body);
const board = async () => (await projects.getProject(project.id)).scenes;

beforeEach(async () => {
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  writeFileSync(join(ROOT(), 'images', 'locked-still.png'), 'png-bytes');
  clearBoardUndo();
  author.prompts = [];
  author.reply = null;
  project = await projects.createProject({ name: 'Example video' });
  await projects.setProjectAnalysis(project.id, { bpm: 120, durationSec: 32, beats: BEATS, downbeats: BEATS.filter((_, i) => i % 4 === 0), sections: SECTIONS });
  // The director locks one chorus shot (a whole-board approval), then adds the rest of the board.
  ({ scenes: [locked] } = await projects.addProjectScenes(project.id, [{ label: 'Chorus hero', prompt: 'Director prompt', framePrompt: 'Director frame', startSec: LOCKED_SPAN[0], endSec: LOCKED_SPAN[1] }]));
  await projects.updateScene(project.id, locked.sceneId, { referenceImageId: 'locked-still.png' });
  await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, productionReview: { ...current.productionReview, approvals: { storyboard: {
    approvedAt: '2026-01-01T00:00:00.000Z', approvedBy: 'director', stage: 'storyboard', basis: productionReviewBasis(current).storyboard,
  } } } } }));
  await projects.addProjectScenes(project.id, SPANS.map(([startSec, endSec]) => ({ label: `Hand ${startSec}`, prompt: `Hand prompt ${startSec}`, startSec, endSec })));
  const locks = shotLocks(await projects.getProject(project.id));
  expect(Object.entries(locks).filter(([, state]) => state === 'locked').map(([id]) => id)).toEqual([locked.sceneId]);
});

it('re-plans only the chosen section, prompting only its shots and keeping the locked shot, and undoes to the board before', async () => {
  const before = await board();
  const res = await plan({ mode: 'replace', sectionIndexes: [2] });
  expect(res.status).toBe(200);
  expect(res.body.promptsSeeded).toBe(true);
  expect(res.body.project.boardUndo).toEqual({ count: 1, label: 're-plan' });

  // The model call lists only the chorus shots that do not overlap the locked one.
  expect(author.prompts).toHaveLength(1);
  const times = [...author.prompts[0].matchAll(/absolute time: ([\d.]+)–([\d.]+)s/g)].map((m) => [Number(m[1]), Number(m[2])]);
  expect(times.length).toBeGreaterThan(0);
  for (const [start, end] of times) {
    expect(start).toBeGreaterThanOrEqual(16);
    expect(end).toBeLessThanOrEqual(LOCKED_SPAN[0]);
  }

  const after = await board();
  // Every shot outside the chorus is as it was (its board position follows the list).
  expect(after.filter((scene) => !inChorus(scene)).map(withoutOrder)).toEqual(before.filter((scene) => !inChorus(scene)).map(withoutOrder));
  // The locked shot keeps its prompt and still; the chorus is re-planned around it.
  expect(after.find((scene) => scene.sceneId === locked.sceneId)).toMatchObject({ prompt: 'Director prompt', framePrompt: 'Director frame', referenceImageId: 'locked-still.png' });
  const replanned = after.filter((scene) => inChorus(scene) && scene.sceneId !== locked.sceneId);
  expect(replanned.length).toBe(times.length);
  expect(replanned.every((scene) => /Planned motion/.test(scene.prompt))).toBe(true);
  expect(after.map((scene) => scene.order)).toEqual(after.map((_, i) => i));
  expect(shotLocks(await projects.getProject(project.id))[locked.sceneId]).toBe('locked');

  const undone = await request(app).post(`/api/music-video/${project.id}/scenes/undo`).send();
  expect(undone.status).toBe(200);
  expect(undone.body.undone).toBe('re-plan');
  expect(await board()).toEqual(before);
});

it('makes a whole-song replace undoable too', async () => {
  const before = await board();
  const res = await plan({ mode: 'replace', seedPrompts: false });
  expect(res.status).toBe(200);
  expect(res.body.project.boardUndo).toEqual({ count: 1, label: 're-plan' });
  expect(await board()).not.toEqual(before);
  expect((await request(app).post(`/api/music-video/${project.id}/scenes/undo`).send()).status).toBe(200);
  expect(await board()).toEqual(before);
});

it('refuses with SHOT_PLAN_STALE when the shots change while the section plan is prepared', async () => {
  const reply = Promise.withResolvers();
  author.reply = reply.promise;
  // A test request is sent once it is awaited or then-ed.
  const planning = plan({ mode: 'replace', sectionIndexes: [2] }).then((res) => res);
  await vi.waitFor(() => expect(author.prompts).toHaveLength(1), { timeout: 10000 });
  const verse = (await board()).find((scene) => scene.startSec === 8);
  await projects.updateScene(project.id, verse.sceneId, { prompt: 'Edited during planning' });
  const edited = await board();
  reply.resolve();
  const res = await planning;
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('SHOT_PLAN_STALE');
  expect(await board()).toEqual(edited);
});

it('validates the chosen sections', async () => {
  const before = await board();
  for (const body of [
    { mode: 'append', sectionIndexes: [1] },
    { sectionIndexes: [1] },
    { mode: 'replace', sectionIndexes: [1, 1] },
    { mode: 'replace', sectionIndexes: [] },
    { mode: 'replace', sectionIndexes: [4] },
  ]) {
    const res = await plan(body);
    expect(res.status).toBe(400);
  }
  expect(author.prompts).toHaveLength(0);
  expect(await board()).toEqual(before);
});
