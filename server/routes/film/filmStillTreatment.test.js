/** An image treatment on a Film shot's still through the public routes, against synthetic pictures. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';
import { imageTreatmentDefaults } from '../../lib/musicVideo/musicVideoImageTreatments.js';

vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-treat-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-treat-') }));
vi.mock('../../services/instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
vi.mock('../../services/mediaAssetIndex/index.js', () => ({ indexImage: vi.fn(async () => {}) }));
vi.mock('../../services/mediaCollections.js', async (importOriginal) => ({ ...(await importOriginal()), listCollections: async () => [] }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-treat-'), { recursive: true, force: true }));

const api = '/api/writers-room/works';
const SCRIPT = ['INT. ROOM - DAY', '[[SHOT A1 2s]]', '[[TAKE wide.png]]', '[[TAKE no.png | Still | rejected]]', '[[TAKE gone.png]]', '[[TAKE sheet.png]]', 'Action.'].join('\n');
const treatment = (over = {}) => ({ ...imageTreatmentDefaults('print', 'wide.png'), date: '1984-07-04', ...over });

describe('Film still treatment', () => {
  let original;
  beforeAll(async () => {
    await mkdir(PATHS.images, { recursive: true });
    original = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#204060' } }).png().toBuffer();
    for (const name of ['wide.png', 'no.png', 'other.png']) await writeFile(join(PATHS.images, name), original);
    await mkdir(PATHS.imageRefs, { recursive: true });
    await writeFile(join(PATHS.imageRefs, 'sheet.png'), original);
    await writeFile(join(PATHS.images, 'wide.metadata.json'), JSON.stringify({ prompt: 'A quiet room', renderMs: 9000 }));
  });

  async function film() {
    const work = (await request(app).post(api).send({ title: 'Example Light', kind: 'screenplay' })).body;
    await request(app).put(`${api}/${work.id}/draft`).send({ body: SCRIPT });
    const saved = (await request(app).get(`${api}/${work.id}`)).body;
    const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
    const url = (shotId) => `${api}/${work.id}/film/shots/${shotId}/image-treatment`;
    return {
      workId: work.id,
      preview: (value, shotId = 'A1') => request(app).get(`${url(shotId)}?treatment=${encodeURIComponent(JSON.stringify(value))}`),
      treat: (value, over = {}, shotId = 'A1') => request(app).post(url(shotId)).send({ draftVersionId: draft.id, expectedContentHash: draft.contentHash, treatment: value, ...over }),
    };
  }

  it('previews without saving, then files a full-size copy as the last take and keeps the original', async () => {
    const { workId, preview, treat } = await film();
    const before = (await readdir(PATHS.images)).length;
    const shown = await preview(treatment());
    expect(shown.status).toBe(200);
    expect(shown.headers['content-type']).toMatch(/^image\/png/);
    expect(await readdir(PATHS.images)).toHaveLength(before);

    const res = await treat(treatment());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const made = await readFile(join(PATHS.images, res.body.filename));
    expect(await sharp(made).metadata()).toMatchObject({ format: 'png', width: 2000, height: 1000 });
    expect(made.equals(original)).toBe(false);
    expect((await readFile(join(PATHS.images, 'wide.png'))).equals(original)).toBe(true);
    const sidecar = JSON.parse(await readFile(join(PATHS.images, res.body.filename.replace('.png', '.metadata.json')), 'utf8'));
    expect(sidecar).toMatchObject({ prompt: 'A quiet room', cleanedFrom: 'wide.png', treatedFrom: 'wide.png', imageTreatment: { type: 'print', date: '1984-07-04' } });
    expect(sidecar).not.toHaveProperty('renderMs');
    const { activeDraftBody } = (await request(app).get(`${api}/${workId}`)).body;
    expect(activeDraftBody).toBe(res.body.work.activeDraftBody);
    expect(activeDraftBody).toMatch(new RegExp(`sheet\\.png\\]\\]\\n\\[\\[TAKE ${res.body.filename} \\| Still \\d · Date stamp\\]\\]`));
  });

  it('treats a take kept in the reference store, which has no sidecar', async () => {
    const { preview, treat } = await film();
    expect((await preview(treatment({ imageId: 'sheet.png' }))).status).toBe(200);
    const res = await treat(treatment({ imageId: 'sheet.png' }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await sharp(join(PATHS.images, res.body.filename)).metadata()).toMatchObject({ width: 2000, height: 1000 });
  });

  it('refuses a picture that is not a usable still of the shot, an unset date and a stale script', async () => {
    const { preview, treat } = await film();
    const before = (await readdir(PATHS.images)).length;
    for (const imageId of ['no.png', 'other.png', 'gone.png']) {
      expect((await treat(treatment({ imageId }))).body.code).toBe('FILM_TREATMENT_SOURCE');
      expect((await preview(treatment({ imageId }))).status).toBe(422);
    }
    expect((await treat(treatment({ date: '' }))).status).toBe(400);
    expect((await treat(treatment(), { expectedContentHash: 'a'.repeat(64) })).status).toBe(409);
    expect((await treat(treatment(), {}, 'Z9')).status).toBe(404);
    expect(await readdir(PATHS.images)).toHaveLength(before);
  });
});
