import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../../../lib/http/index.js';
import { request } from '../../../lib/testHelper.js';
import { errorMiddleware } from '../../../lib/errorHandler.js';
import { makePathsProxy } from '../../../lib/mockPathsDataRoot.js';

let tempRoot;

vi.mock('../../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

const local = await import('../local.js');
const { wrDraftPath } = await import('../_shared.js');
const { default: filmWorkRoutes } = await import('../../../routes/film/filmWork.js');

const app = express();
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
