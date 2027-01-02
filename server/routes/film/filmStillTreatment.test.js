/** An image treatment on a Film shot's still through the public routes, against synthetic pictures. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';
import { imageTreatmentDefaults } from '../../lib/musicVideo/musicVideoImageTreatments.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../../test/helpers/hostControlTestHarness.js';

const auth = vi.hoisted(() => ({ enabled: false }));
const treatmentMocks = vi.hoisted(() => ({ renderImageTreatment: null }));
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-treat-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-treat-') }));
vi.mock('../../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../../services/musicVideo/imageTreatments.js', async (importOriginal) => {
  const original = await importOriginal();
  treatmentMocks.renderImageTreatment = vi.fn((...args) => original.renderImageTreatment(...args));
  return { ...original, renderImageTreatment: treatmentMocks.renderImageTreatment };
});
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
const SCRIPT = ['INT. ROOM - DAY', '[[SHOT A1 2s]]', '[[TAKE wide.png]]', '[[TAKE no.png | Still | rejected]]', '[[TAKE layout.png | 3D rehearsal 1 #rehearsal | rejected]]', '[[TAKE gone.png]]', '[[TAKE sheet.png]]', 'Action.'].join('\n');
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
    expect((await treat(treatment({ imageId: 'layout.png' }))).body.error).toBe('layout.png is a 3D rehearsal, not a still of the film.');
    expect((await treat(treatment({ date: '' }))).status).toBe(400);
    expect((await treat(treatment(), { expectedContentHash: 'a'.repeat(64) })).status).toBe(409);
    expect((await treat(treatment(), {}, 'Z9')).status).toBe(404);
    expect(await readdir(PATHS.images)).toHaveLength(before);
  });
});

describe('Film still treatment host-control authorization', () => {
  const mounts = [['/api/writers-room', writersRoomRoutes]];
  let previewPath;

  beforeAll(async () => {
    await mkdir(PATHS.images, { recursive: true });
    const img = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#204060' } }).png().toBuffer();
    await writeFile(join(PATHS.images, 'wide.png'), img);
    const created = await request(app).post(api).send({ title: 'Example Gate', kind: 'screenplay' });
    await request(app).put(`${api}/${created.body.id}/draft`).send({ body: SCRIPT });
    previewPath = `${api}/${created.body.id}/film/shots/A1/image-treatment?treatment=${encodeURIComponent(JSON.stringify(treatment()))}`;
  });

  beforeEach(() => {
    auth.enabled = false;
    treatmentMocks.renderImageTreatment.mockClear();
  });

  it('refuses remote unauthenticated, managed-app, and cross-site callers without invoking renderImageTreatment', async () => {
    await expectRemoteRefusal(mounts, ['get', previewPath, undefined, treatmentMocks.renderImageTreatment]);

    const headRefused = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['head', previewPath]);
    expect(headRefused.status).toBe(403);
    expect(treatmentMocks.renderImageTreatment).not.toHaveBeenCalled();

    const managed = await callRoute(
      await hostControlApp('127.0.0.1', mounts),
      ['get', previewPath],
      { Authorization: 'Bearer mu1_example' },
    );
    expect([managed.status, managed.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(treatmentMocks.renderImageTreatment).not.toHaveBeenCalled();

    const crossSite = await callRoute(
      await hostControlApp('127.0.0.1', mounts),
      ['get', previewPath],
      { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' },
    );
    expect([crossSite.status, crossSite.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(treatmentMocks.renderImageTreatment).not.toHaveBeenCalled();
  });

  it('allows local loopback operators, signed-in operator sessions, and delegated agent sessions', async () => {
    await expectAuthorizedWorkflows({
      auth,
      mounts,
      workflows: [['get', previewPath, undefined, treatmentMocks.renderImageTreatment, 200]],
    });

    const { createSession } = await import('../../services/auth.js');
    auth.enabled = true;
    const operator = await createSession();
    const before = treatmentMocks.renderImageTreatment.mock.calls.length;
    const response = await callRoute(
      await hostControlApp(REMOTE_ADDRESS, mounts),
      ['get', previewPath],
      { Authorization: `Bearer ${operator.token}` },
    );
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^image\/png/);
    expect(treatmentMocks.renderImageTreatment).toHaveBeenCalledTimes(before + 1);
  });
});
