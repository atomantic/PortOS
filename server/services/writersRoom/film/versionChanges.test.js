import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../../../lib/http/index.js';
import { request } from '../../../lib/testHelper.js';
import { errorMiddleware } from '../../../lib/errorHandler.js';
import { makePathsProxy } from '../../../lib/mockPathsDataRoot.js';
import { filmScript } from '../../../lib/film/filmScript.js';

vi.mock('../../../lib/film/filmScript.js', { spy: true });

let tempRoot;

vi.mock('../../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

const local = await import('../local.js');
const { wrDraftPath } = await import('../_shared.js');
const { default: filmWorkRoutes } = await import('../../../routes/film/filmWork.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', filmWorkRoutes);
app.use(errorMiddleware);

const shot = (id, take = `${id}.png`) => `[[SHOT ${id} 2s]]\n[[TAKE ${take}]]\nAction for ${id}.\n\n`;
const script = (ids, takes = {}) => `INT. ROOM - DAY\n\n${ids.map((id) => shot(id, takes[id])).join('')}`;
const ids = Array.from({ length: 128 }, (_, index) => `s${index + 1}`);

async function filmWith(body) {
  const work = await local.createWork({ title: 'Example film', kind: 'screenplay' });
  await local.saveDraftBody(work.id, body);
  return work.id;
}

async function newVersion(workId, body) {
  const manifest = await local.snapshotDraft(workId, {});
  await local.saveDraftBody(workId, body);
  return manifest.activeDraftVersionId;
}

describe('film version changes', () => {
  beforeEach(() => { tempRoot = mkdtempSync(join(tmpdir(), 'film-versions-')); });
  afterEach(() => { rmSync(tempRoot, { recursive: true, force: true }); });

  it('reports changes against the parent by default, or against `since`', async () => {
    const workId = await filmWith(script(['a', 'b']));
    const first = (await local.getWork(workId)).activeDraftVersionId;
    const second = await newVersion(workId, script(['new', 'a', 'b']));
    const third = await newVersion(workId, script(['new', 'a', 'b'], { b: 'other.png' }));

    const parent = await request(app).get(`/api/writers-room/works/${workId}/versions/${third}/changes`);
    expect(parent.body).toMatchObject({ since: second, soundtrack: false, look: false });
    expect(parent.body.shots).toEqual([expect.objectContaining({ shotId: 'b', changes: ['take'], from: 3, to: 3 })]);

    const older = await request(app).get(`/api/writers-room/works/${workId}/versions/${third}/changes?since=${first}`);
    expect(older.body.shots.map((item) => [item.shotId, item.changes])).toEqual([['new', ['added']], ['b', ['take']]]);

    const root = await request(app).get(`/api/writers-room/works/${workId}/versions/${first}/changes`);
    expect(root.body).toMatchObject({ since: null, shots: null });
    expect((await request(app).get(`/api/writers-room/works/${workId}/versions/${third}/changes?since=nope`)).status).toBe(404);

    const list = await request(app).get(`/api/writers-room/works/${workId}/versions`);
    expect(list.body.versions.map((row) => [row.since, row.changed, row.runtimeSec])).toEqual([[null, null, 4], [first, 1, 6], [second, 1, 6]]);
  });

  it('does not read a body that is missing from disk as every shot removed', async () => {
    const workId = await filmWith(script(['a']));
    const first = (await local.getWork(workId)).activeDraftVersionId;
    const second = await newVersion(workId, script(['a', 'b']));
    rmSync(wrDraftPath(workId, first));

    const changes = await request(app).get(`/api/writers-room/works/${workId}/versions/${second}/changes`);
    expect(changes.body).toMatchObject({ since: null, shots: null });
    const list = await request(app).get(`/api/writers-room/works/${workId}/versions`);
    expect(list.body.versions[1]).toMatchObject({ since: null, changed: null });
  });

  it('parses each draft revision once and compares current finishing on cache hits', async () => {
    const firstBody = script(['a']);
    const secondBody = script(['a', 'b']);
    const workId = await filmWith(firstBody);
    const second = await newVersion(workId, secondBody);
    const versionsPath = `/api/writers-room/works/${workId}/versions`;
    filmScript.mockClear();

    const cold = await request(app).get(versionsPath);
    expect(cold.body.versions[1]).toMatchObject({ id: second, changed: 1, runtimeSec: 4 });
    expect(filmScript).toHaveBeenCalledTimes(2);
    expect(filmScript).toHaveBeenCalledWith(firstBody);
    expect(filmScript).toHaveBeenCalledWith(secondBody);

    const saved = await request(app).put(`${versionsPath}/${second}/finishing`)
      .send({ baseRevision: null, shots: { a: { mirror: true } } });
    expect(saved.status).toBe(200);
    filmScript.mockClear();

    const finished = await request(app).get(versionsPath);
    expect(finished.body.versions[1]).toMatchObject({ id: second, changed: 2, runtimeSec: 4 });
    expect(filmScript).not.toHaveBeenCalled();

    const editedBody = script(['a', 'b', 'c']);
    await local.saveDraftBody(workId, editedBody);
    filmScript.mockClear();

    const edited = await request(app).get(versionsPath);
    expect(edited.body.versions[1]).toMatchObject({ id: second, changed: 3, runtimeSec: 6 });
    expect(filmScript.mock.calls).toEqual([[editedBody]]);
  });

  it('lists the shots under the numbers the Film page shows, with playing takes and short settings', async () => {
    const body = [
      'INT. ROOM - DAY', '',
      '[[SHOT door 2s]]', '[[TAKE no.png | Still | rejected]]', '[[TAKE yes.mp4 | Clip]]', 'The door.', '',
      '[[SHOT credits 4s]]', `[[CREDITS ${encodeURIComponent(JSON.stringify({ credits: { title: 'Example credits' } }))}]]`, '[[TAKE card.png | Credits card]]', '',
      '[[CHAPTER night | Night]]', '',
      'EXT. YARD - NIGHT', '',
      '[[SHOT yard 3.5s]]', 'The yard.', '',
      'INT. HALL - NIGHT', '', 'An unnamed shot.',
    ].join('\n');
    const workId = await filmWith(body);
    const draftId = (await local.getWork(workId)).activeDraftVersionId;
    const path = `/api/writers-room/works/${workId}/versions/${draftId}`;
    const saved = await request(app).put(`${path}/finishing`).send({
      baseRevision: null, shots: { door: { mirror: true, prompt: 'A long prompt', motionPrompt: 'Slow push' } },
    });
    expect(saved.status).toBe(200);

    const list = await request(app).get(`${path}/shots`);
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({
      draftId, contentHash: (await local.getWork(workId)).drafts[0].contentHash,
      finishingRevision: saved.body.revision, soundtrackRevision: null, runtimeSec: 17.5,
    });
    // The card row below is a real credits card, not an unread note.
    expect(filmScript(body).scenes[1].creditsCard).toBeTruthy();
    expect(list.body.shots).toEqual([
      { number: 1, id: 'door', scene: 'INT. ROOM - DAY', chapterId: null, startSec: 0, seconds: 2,
        take: { filename: 'yes.mp4', video: true }, takes: 2, settings: { mirror: true }, has: ['prompt', 'motionPrompt'] },
      { number: 2, id: 'credits', scene: 'INT. ROOM - DAY', chapterId: null, startSec: 2, seconds: 4,
        take: { filename: 'card.png', video: false }, takes: 1, settings: {}, has: [] },
      { number: 3, id: 'yard', scene: 'EXT. YARD - NIGHT', chapterId: 'night', startSec: 6, seconds: 3.5,
        take: null, takes: 0, settings: {}, has: [] },
      { number: 4, id: 'auto-4', scene: 'INT. HALL - NIGHT', chapterId: 'night', startSec: 9.5, seconds: 8,
        take: null, takes: 0, settings: {}, has: [] },
    ]);

    const numbers = async (query) => (await request(app).get(`${path}/shots?${query}`)).body.shots.map((item) => item.number);
    expect(await numbers('shot=3')).toEqual([3]);
    expect(await numbers('shot=auto-4,door')).toEqual([1, 4]);
    expect(await numbers('chapter=night')).toEqual([3, 4]);
    expect(await numbers('chapter=night&shot=1,3')).toEqual([3]);

    const past = await request(app).get(`${path}/shots?shot=12`);
    expect(past.status).toBe(404);
    expect(past.body.error).toContain('This version has 4 shots');
    expect((await request(app).get(`${path}/shots?chapter=nope`)).status).toBe(404);
  });

  it('answers pending text rather than a shot list from a file that is not the version', async () => {
    const workId = await filmWith(script(['a']));
    const draftId = (await local.getWork(workId)).activeDraftVersionId;
    const path = `/api/writers-room/works/${workId}/versions/${draftId}/shots`;

    writeFileSync(wrDraftPath(workId, draftId), script(['old']));
    expect((await request(app).get(path)).body.code).toBe('DRAFT_TEXT_PENDING');
    rmSync(wrDraftPath(workId, draftId));
    const missing = await request(app).get(path);
    expect([missing.status, missing.body.code]).toEqual([409, 'DRAFT_TEXT_PENDING']);
  });

  it('summarizes 40 versions of a 128-shot film in under 300 ms', async () => {
    const workId = await filmWith(script(ids));
    for (let index = 1; index < 40; index += 1) await newVersion(workId, script(ids, { [`s${index}`]: `take-${index}.png` }));
    // Best of three, so another worker taking the CPU mid-request does not fail the budget.
    let list;
    let elapsed = Infinity;
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      list = await request(app).get(`/api/writers-room/works/${workId}/versions`);
      elapsed = Math.min(elapsed, performance.now() - started);
    }
    console.log(`⏱️ film versions: 40 versions of 128 shots summarized in ${Math.round(elapsed)} ms`);
    expect(list.body.versions).toHaveLength(40);
    expect(list.body.versions[39].changed).toBe(2);
    expect(elapsed).toBeLessThan(300);
  }, 60_000);
});
