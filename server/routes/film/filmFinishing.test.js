import { describe, expect, it, vi, afterAll } from 'vitest';
import { rm } from 'fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { filmLookPreset } from '../../lib/film/filmLook.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-finishing-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-finishing-'), { recursive: true, force: true }));

describe('Film finishing (film look + start/mid/end shot effects)', () => {
  it('saves film look and per-shot effects per draft version and keeps them through saves, snapshots and version switches', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Reel', kind: 'screenplay' })).body;
    const first = work.activeDraftVersionId;
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const active = (data) => data.drafts.find((draft) => draft.id === data.activeDraftVersionId);
    const save = (draftId, payload) => request(app)
      .put(`/api/writers-room/works/${work.id}/versions/${draftId}/finishing`)
      .send(payload);

    expect(active(await read())).not.toHaveProperty('finishing');

    const vision500t = filmLookPreset('kodak-vision3-500t');
    const clean = filmLookPreset('none');
    const firstSave = await save(first, {
      baseRevision: null,
      filmLook: vision500t,
      shots: {
        A1: {
          transitionIn: 'camera-flash',
          wipeOut: { style: 'push-left', lengthSec: 0.4 },
          cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.6 },
          glitches: [{ atSec: 2.5, style: 'color-split', lengthSec: 0.5, strength: 0.8 }],
        },
        A2: {
          filmLook: clean,
        },
        A3: {},
      },
    });
    expect(firstSave.status).toBe(200);
    expect(firstSave.body.filmLook).toEqual(vision500t);
    expect(firstSave.body.shots).toEqual({
      A1: {
        transitionIn: 'camera-flash',
        wipeOut: { style: 'push-left', lengthSec: 0.4 },
        cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.6 },
        glitches: [{ atSec: 2.5, style: 'color-split', lengthSec: 0.5, strength: 0.8 }],
      },
      A2: { filmLook: clean },
    });

    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'EXT. PIER\n[[SHOT A1 8s | Wide]]\nFog rolls in.' });
    expect(active(await read()).finishing).toEqual(firstSave.body);

    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const second = (await read()).activeDraftVersionId;
    expect(active(await read()).finishing).toEqual(firstSave.body);

    // Clearing the film look collapses neutral to null without affecting draft 1.
    const cleared = await save(second, { baseRevision: firstSave.body.revision, filmLook: clean, shots: {} });
    expect(cleared.status).toBe(200);
    expect(cleared.body.filmLook).toBeNull();
    expect(cleared.body.shots).toEqual({});

    // Stale revision conflicts with 409.
    const conflict = await save(second, { baseRevision: firstSave.body.revision, filmLook: null, shots: {} });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('FINISHING_CONFLICT');

    // Switching back to draft 1 restores its independent finishing state.
    await request(app).patch(`/api/writers-room/works/${work.id}/versions/${first}`);
    expect(active(await read()).finishing).toEqual(firstSave.body);
  });

  it('rejects unknown film look keys, unsupported versions and invalid shot effects', async () => {
    const send = (body) => request(app)
      .put('/api/writers-room/works/wr-work-x/versions/wr-draft-x/finishing')
      .send(body);
    expect((await send({ baseRevision: null, filmLook: { version: 4 } })).status).toBe(400);
    expect((await send({ baseRevision: null, filmLook: { bogus: 1 } })).status).toBe(400);
    expect((await send({ baseRevision: null, shots: { A1: { transitionIn: 'not-a-glitch' } } })).status).toBe(400);
    expect((await send({ baseRevision: null, shots: { A1: { wipeIn: { style: 'spiral' } } } })).status).toBe(400);
    expect((await send({ baseRevision: null, shots: { A1: { cutEffect: { style: 'explode' } } } })).status).toBe(400);
  });
});
