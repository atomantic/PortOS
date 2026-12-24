import { describe, expect, it, vi, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-repair-pin-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-repair-pin-'), { recursive: true, force: true }));

const BODY = 'INT. KITCHEN\n[[SHOT a1 4s | Wide]]\n[[TAKE still-1.png | Still 1 | approved]]\n[[TAKE still-2.png | Still 2]]\nShe reaches for the cup.\n'
  + 'INT. HALL\n[[SHOT a2 3s]]\n[[TAKE hall.mp4]]\nShe walks out.';

describe('Film take repair pins (#25126)', () => {
  it('pins a still, records a broken hand apart from the fixed fault, and survives versions without touching script or finishing', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Reel', kind: 'screenplay' })).body;
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: BODY });
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const draftId = (await read()).activeDraftVersionId;
    const finishing = await request(app).put(`/api/writers-room/works/${work.id}/versions/${draftId}/finishing`)
      .send({ baseRevision: null, shots: { a1: { prompt: 'A cup on a table' } } });
    const base = `/api/writers-room/works/${work.id}/film`;
    const url = `${base}/shots/a1/take-repair-pin`;

    // A provisional or unknown shot cannot be pinned.
    expect((await request(app).put(`${base}/shots/zz/take-repair-pin`).send({ baseRevision: null, pin: { media: { kind: 'still', id: 'x.png', label: '' } } })).status).toBe(404);

    const pinned = await request(app).put(url).send({ baseRevision: null, pin: {
      media: { kind: 'still', id: 'still-1.png', label: 'Still 1' }, version: draftId,
      preserve: ['her expression'], fault: 'The cup should be blue', request: { prompt: 'A red cup on a table' },
    } });
    expect(pinned.status).toBe(200);
    const pin = pinned.body.pins.a1;
    expect(pin).toMatchObject({ media: { kind: 'still', id: 'still-1.png' }, version: draftId, range: null });

    const checked = await request(app).post(`${url}/checks`).send({ baseRevision: pin.revision, check: {
      candidateId: 'still-2.png', details: { 'her expression': 'kept' }, fault: 'fixed', fullImage: 'problem', note: 'Left hand has six fingers',
    } });
    expect(checked.status).toBe(200);
    const result = await request(app).post(`${url}/compare`).send({ proposed: { prompt: 'A blue cup on a table' }, candidateId: 'still-2.png' });
    expect(result.body).toMatchObject({ mediaStatus: 'available', checkTimes: [], neighbors: { previous: null, next: 'a2' } });
    // The corrected still stays reviewable in full: its fixed fault never hides the new problem.
    expect(result.body.check).toMatchObject({ fault: 'fixed', fullImage: 'problem', regression: true, complete: true });

    // A one-sided cut at the sequence end.
    await request(app).put(`${base}/shots/a2/take-repair-pin`).send({ baseRevision: null, pin: { media: { kind: 'clip', id: 'hall.mp4', label: 'Clip' } } });
    expect((await request(app).post(`${base}/shots/a2/take-repair-pin/compare`).send({ proposed: {} })).body.neighbors).toEqual({ previous: 'a1', next: null });

    // A new version keeps the pin; the script and finishing are untouched by every pin write.
    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const after = await read();
    expect(after.activeDraftVersionId).not.toBe(draftId);
    expect((await request(app).get(`${base}/take-repair-pins`)).body.pins.a1.media.id).toBe('still-1.png');
    expect(after.drafts.find((draft) => draft.id === draftId).finishing).toEqual(finishing.body);
    expect(after.activeDraftBody).toContain('[[TAKE still-1.png | Still 1 | approved]]');

    // The pinned still leaves the script: reported missing, never replaced by the newest take.
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: BODY.replace('[[TAKE still-1.png | Still 1 | approved]]\n', '') });
    const missing = await request(app).post(`${url}/compare`).send({ proposed: {} });
    expect(missing.body).toMatchObject({ mediaStatus: 'missing', pin: { media: { id: 'still-1.png' } } });
  });
});
