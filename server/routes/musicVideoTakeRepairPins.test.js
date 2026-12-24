/**
 * Music Video take repair pins (#25126) through the real router and the file-backed project store:
 * a pinned take stays the baseline while newer takes and prompts arrive, stale writes are refused,
 * checks record each protected detail apart from the fault, and nothing else on the shot changes.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { slotTakeNote } from '../lib/musicVideo/musicVideoTakeNote.js';

const ROOT = () => lazyTempDataRoot('mv-repair-pin-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

let project;
let sceneA;
let sceneB;
const take = (n, extra = {}) => ({
  takeId: `mvt-${n}`, kind: 'video', assetId: `clip-${n}.mp4`, source: 'generated', provider: 'example', status: 'candidate',
  note: null, use: 'final', createdAt: `2026-01-0${n}T00:00:00.000Z`, ...extra,
});
const setTakes = (takes) => projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
  scenes: current.scenes.map((scene) => (scene.sceneId === sceneA.sceneId ? { ...scene, takes } : scene)) } }));

beforeEach(async () => {
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  project = await projects.createProject({ name: 'Example Video' });
  ({ scenes: [sceneA, sceneB] } = await projects.addProjectScenes(project.id, [{ prompt: 'a kitchen at noon' }, { prompt: 'the hallway' }]));
  await setTakes([take(1), take(2, { status: 'approved', prompt: 'The girl laughs. The red cup sits on the table.' })]);
});
afterAll(cleanupTempDataRoots);

const base = () => `/api/music-video/${project.id}`;
const pinUrl = (sceneId = sceneA.sceneId) => `${base()}/scenes/${sceneId}/take-repair-pin`;
const pinTake2 = (extra = {}) => request(app).put(pinUrl()).send({ baseRevision: null, pin: {
  media: { kind: 'clip', id: 'clip-2.mp4', takeId: 'mvt-2', label: 'Take 2' },
  range: { inSec: 0.5, outSec: 3 },
  preserve: ['girl laughs'],
  fault: 'The cup should be blue',
  request: { prompt: 'The girl laughs. The red cup sits on the table.', references: [{ id: 'girl.png', role: 'character' }, { id: 'kitchen.png', role: 'set' }], model: 'example-model' },
  ...extra,
} });
const compare = (body) => request(app).post(`${pinUrl()}/compare`).send(body);

describe('Music Video take repair pins', () => {
  it('keeps take 2 as the baseline through a changed prompt and reference and newer takes, and newest-note forwarding still works', async () => {
    const pinned = await pinTake2();
    expect(pinned.status).toBe(200);
    const pin = pinned.body.pins[sceneA.sceneId];
    expect(pin).toMatchObject({ media: { id: 'clip-2.mp4', kind: 'clip' }, range: { inSec: 0.5, outSec: 3 }, checks: [], promotedFrom: null });

    // Take 3 changed the prompt and a reference; take 4 is the newest, with a note for the next attempt.
    await setTakes([take(1), take(2, { status: 'approved' }), take(3, { prompt: 'The red cup is blue now.' }), take(4, { note: 'warmer light' })]);
    const proposed = { prompt: 'The red cup is blue now. The girl smiles.', references: [{ id: 'kitchen.png', role: 'set' }, { id: 'girl-alt.png', role: 'character' }], model: 'example-model' };
    for (const candidateId of ['clip-3.mp4', 'clip-4.mp4']) {
      const result = await compare({ proposed, candidateId, baselineSec: 4, candidateSec: 1.5 });
      expect(result.status).toBe(200);
      expect(result.body.pin.media.id).toBe('clip-2.mp4');
      expect(result.body.mediaStatus).toBe('available');
      expect(result.body.diff.prompt.removed).toEqual(['The girl laughs.', 'The red cup sits on the table.']);
      expect(result.body.diff.references).toMatchObject({ status: 'changed', added: [{ id: 'girl-alt.png' }], removed: [{ id: 'girl.png' }] });
      expect(result.body.diff.protectedWording).toEqual([{ phrase: 'girl laughs', status: 'lost', before: 1, after: 0 }]);
      expect(result.body.diff.fields.find((field) => field.key === 'model').status).toBe('same');
      // Mismatched lengths: the 1.5 s candidate never reaches the pin's middle or out edge.
      expect(result.body.checkTimes.map((point) => [point.id, point.inCandidate])).toEqual([['in', true], ['middle', false], ['out', false]]);
      expect(result.body.neighbors).toEqual({ previous: null, next: sceneB.sceneId });
    }
    const stored = (await projects.getProject(project.id)).scenes.find((scene) => scene.sceneId === sceneA.sceneId);
    expect(slotTakeNote(stored, 'clip')).toBe('warmer light');
  });

  it('records a lost reaction as a regression even when the prop is fixed, apart from the fault', async () => {
    const pin = (await pinTake2()).body.pins[sceneA.sceneId];
    const checked = await request(app).post(`${pinUrl()}/checks`).send({ baseRevision: pin.revision, check: {
      candidateId: 'clip-3.mp4', candidateLabel: 'Take 3', details: { 'girl laughs': 'lost' }, fault: 'fixed',
    } });
    expect(checked.status).toBe(200);
    const result = await compare({ proposed: {}, candidateId: 'clip-3.mp4' });
    expect(result.body.check).toMatchObject({ regression: true, lost: ['girl laughs'], fault: 'fixed', recorded: true, complete: true });

    // An identical request is text evidence only: no check recorded means no verdict.
    const same = await compare({ proposed: pin.request, candidateId: 'clip-4.mp4' });
    expect(same.body.diff.flagged).toBe(0);
    expect(same.body.check).toMatchObject({ recorded: false, complete: false, regression: false });
  });

  it('refuses stale writes and checks, and changes nothing but the pin', async () => {
    const before = await projects.getProject(project.id);
    const first = (await pinTake2()).body.pins[sceneA.sceneId];
    expect((await pinTake2()).status).toBe(409);
    const edited = await request(app).put(pinUrl()).send({ baseRevision: first.revision, pin: {
      media: first.media, preserve: ['girl laughs', 'steam over the cup'], fault: 'cup color',
    } });
    expect(edited.status).toBe(200);
    // Same media: the recorded request and pin time stay, so the baseline cannot drift with the notes.
    expect(edited.body.pins[sceneA.sceneId]).toMatchObject({ request: first.request, pinnedAt: first.pinnedAt, preserve: ['girl laughs', 'steam over the cup'] });
    const stale = await request(app).post(`${pinUrl()}/checks`).send({ baseRevision: first.revision, check: { candidateId: 'clip-1.mp4', fault: 'fixed' } });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('TAKE_REPAIR_PIN_CONFLICT');

    const after = await projects.getProject(project.id);
    const strip = (p) => p.scenes.map(({ sceneId, takes, prompt, videoHistoryId }) => ({ sceneId, takes, prompt, videoHistoryId }));
    expect(strip(after)).toEqual(strip(before));
    expect(after.productionReview).toEqual(before.productionReview);
  });

  it('promotes explicitly, reports a lost asset without substituting the newest take, and clears to no baseline', async () => {
    const first = (await pinTake2()).body.pins[sceneA.sceneId];
    const promoted = await request(app).put(pinUrl()).send({ baseRevision: first.revision, pin: {
      media: { kind: 'clip', id: 'clip-1.mp4', label: 'Take 1' }, preserve: first.preserve, fault: '',
    } });
    const pin = promoted.body.pins[sceneA.sceneId];
    expect(pin).toMatchObject({ media: { id: 'clip-1.mp4' }, promotedFrom: { id: 'clip-2.mp4', label: 'Take 2' }, request: { prompt: null, references: null } });

    // Unknown prompt metadata stays unknown in the diff.
    const unknown = await compare({ proposed: { prompt: 'Anything' } });
    expect(unknown.body.diff.prompt.status).toBe('unknown');
    expect(unknown.body.diff.protectedWording[0].status).toBe('unknown');

    await setTakes([take(2), take(5)]);
    const missing = await compare({ proposed: {} });
    expect(missing.body.mediaStatus).toBe('missing');
    expect(missing.body.pin.media.id).toBe('clip-1.mp4');

    const cleared = await request(app).put(pinUrl()).send({ baseRevision: pin.revision, pin: null });
    expect(cleared.body.pins).toEqual({});
    expect((await compare({ proposed: {} })).status).toBe(404);
    expect((await request(app).get(`${base()}/take-repair-pins`)).body).toEqual({ pins: {} });
  });

  // The open project leaves out the prompt of a take the shot does not use (#25799). A baseline that then saved
  // "no prompt" would keep it: an edit never replaces the request of the same media.
  it.each([
    ['an older tab, which sends no prompt', { prompt: null, model: null }],
    ['a tab or agent that passes the mark on', { promptOmitted: true, model: 'example-model' }],
    ['a request that is left out', undefined],
  ])('pins the stored prompt for %s', async (_who, sent) => {
    const open = (await request(app).get(base())).body.scenes[0].takes.find((item) => item.takeId === 'mvt-2');
    expect(open).toMatchObject({ promptOmitted: true });
    const pinned = await pinTake2({ request: sent });
    expect(pinned.status).toBe(200);
    const pin = pinned.body.pins[sceneA.sceneId];
    expect(pin.request.prompt).toBe('The girl laughs. The red cup sits on the table.');
    expect(pin.request).not.toHaveProperty('promptOmitted');
    expect((await projects.getProject(project.id)).takeRepairPins[sceneA.sceneId].request).toEqual(pin.request);
  });

  it('refuses a left-out prompt when the take is no longer on the shot, and records none for a take that has none', async () => {
    const gone = await pinTake2({ media: { kind: 'clip', id: 'clip-9.mp4', label: 'Take 9' }, request: { promptOmitted: true } });
    expect(gone.body.code).toBe('TAKE_REPAIR_TAKE_GONE');
    const bare = await pinTake2({ media: { kind: 'clip', id: 'clip-1.mp4', label: 'Take 1' }, request: { prompt: null } });
    expect(bare.body.pins[sceneA.sceneId].request.prompt).toBeNull();
  });

  it('refuses a pin on a shot that does not exist and an invalid range', async () => {
    expect((await request(app).put(pinUrl('no-such-shot')).send({ baseRevision: null, pin: { media: { kind: 'clip', id: 'clip-1.mp4', label: '' } } })).status).toBe(404);
    expect((await pinTake2({ range: { inSec: 3, outSec: 1 } })).status).toBe(400);
  });
});
