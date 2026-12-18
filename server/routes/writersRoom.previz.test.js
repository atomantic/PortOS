import { describe, expect, it, vi, afterAll } from 'vitest';
import { rm } from 'fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-previz-') }));
vi.mock('../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('./writersRoom.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-previz-'), { recursive: true, force: true }));

const previz = {
  cast: [{ id: 'i-ana', name: 'Ana', ingredientId: 'cat-ana' }, { id: 'i-ana-2', name: 'Ana', scale: 0.5 }],
  shots: {
    A1: {
      set: { kind: 'builtin', id: 'room' },
      holderId: 'i-ana',
      camera: [{ at: 0, position: [0, 1.6, 6], target: [0, 1.2, 0], focalLengthMm: 35 }],
      blocking: [
        { instanceId: 'i-ana', gaze: true, keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, pose: 'sit' }, { at: 0.5, position: [0, 0, 0], facingDegrees: 0, head: { yaw: 60, pitch: -5, roll: 0 } }] },
        { instanceId: 'i-ana-2', keys: [{ at: 0, position: [1, 0, 0], facingDegrees: 90, pose: 'crouch' }] },
      ],
    },
  },
};

describe('Film previz per draft version', () => {
  it('saves blocking per version, refuses stale or malformed writes whole, and keeps it through snapshots and version switches', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Reel', kind: 'screenplay' })).body;
    const first = work.activeDraftVersionId;
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const active = (data) => data.drafts.find((draft) => draft.id === data.activeDraftVersionId);
    const save = (draftId, payload) => request(app).put(`/api/writers-room/works/${work.id}/versions/${draftId}/previz`).send(payload);

    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'INT. KITCHEN - DAY\n[[SHOT A1 6s | Seated POV]]\nAna glances at the door.' });
    const saved = active(await read());
    expect(saved).not.toHaveProperty('previz');

    const firstSave = await save(first, { baseRevision: null, baseContentHash: saved.contentHash, previz });
    expect(firstSave.status).toBe(200);
    expect(firstSave.body).toEqual({ revision: expect.any(String), ...previz });

    // A stale previz revision, a stale screenplay and malformed blocking all fail without changing what is stored.
    const stale = await save(first, { baseRevision: null, baseContentHash: saved.contentHash, previz: { cast: [], shots: {} } });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('PREVIZ_CONFLICT');
    const staleDraft = await save(first, { baseRevision: firstSave.body.revision, baseContentHash: 'f'.repeat(64), previz: { cast: [], shots: {} } });
    expect(staleDraft.status).toBe(409);
    expect(staleDraft.body.code).toBe('PREVIZ_DRAFT_CONFLICT');
    const malformed = await save(first, { baseRevision: firstSave.body.revision, baseContentHash: saved.contentHash,
      previz: { ...previz, shots: { A1: { ...previz.shots.A1, aimId: 'i-nobody' } } } });
    expect(malformed.status).toBe(400);
    const unbounded = await save(first, { baseRevision: firstSave.body.revision, baseContentHash: saved.contentHash,
      previz: { ...previz, shots: { A1: { blocking: [{ instanceId: 'i-ana', keys: [{ at: 0, position: [0, 0, 1e9], facingDegrees: 0 }] }] } } } });
    expect(unbounded.status).toBe(400);
    expect(active(await read()).previz).toEqual(firstSave.body);

    // A prose save keeps the blocking; the next previz save must name the new screenplay.
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'INT. KITCHEN - DAY\n[[SHOT A1 9s | Seated POV]]\nAna glances at the door.' });
    const retimed = active(await read());
    expect(retimed.previz).toEqual(firstSave.body);
    expect((await save(first, { baseRevision: firstSave.body.revision, baseContentHash: saved.contentHash, previz })).body.code).toBe('PREVIZ_DRAFT_CONFLICT');

    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const second = (await read()).activeDraftVersionId;
    expect(active(await read()).previz).toEqual(firstSave.body);

    const cleared = await save(second, { baseRevision: firstSave.body.revision, baseContentHash: retimed.contentHash, previz: { cast: [], shots: {} } });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ revision: expect.any(String), cast: [], shots: {} });

    await request(app).patch(`/api/writers-room/works/${work.id}/versions/${first}`);
    expect(active(await read()).previz).toEqual(firstSave.body);
  });

  it('404s an unknown version', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Short', kind: 'screenplay' })).body;
    const response = await request(app).put(`/api/writers-room/works/${work.id}/versions/wr-draft-missing/previz`)
      .send({ baseRevision: null, baseContentHash: 'a'.repeat(64), previz: { cast: [], shots: {} } });
    expect(response.status).toBe(404);
  });
});
