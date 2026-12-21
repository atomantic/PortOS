import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { saveContinuityReport } from '../services/continuityAudit/reports.js';
import { request } from '../lib/testHelper.js';
import router from './continuity.js';

const projectId = `mv-${randomUUID()}`;
const universeId = `universe-${randomUUID()}`;
const shotIds = ['shot-one', 'shot-two', 'shot-three'];
vi.mock('../services/musicVideo/projects/projects.js', () => ({
  getStoredProjectRecord: async (id) => id === projectId ? {
    concept: { universeId },
    scenes: shotIds.map((sceneId, order) => ({ sceneId, order, startSec: order * 3, endSec: (order + 1) * 3 })),
  } : null,
}));
vi.mock('../services/provider/providers.js', async importOriginal => ({
  ...await importOriginal(), getProviderById: async id => ({ id, type: 'api', enabled: true }),
}));
vi.mock('../services/universeBuilder/crud.js', () => ({
  getUniverse: async (id) => {
    if (id !== universeId) throw Object.assign(new Error('Universe not found'), { code: 'NOT_FOUND' });
    return { id };
  },
}));

const health = await checkHealth();
const runDb = requireDbOrSkip('routes/continuity.db.test', health.connected, health.error);
if (runDb) await ensureSchema();

const app = express();
app.use(express.json());
app.use('/api/continuity', router);
app.use(errorMiddleware);
const projectPath = `/api/continuity/music-video/${projectId}`;
const universePath = `/api/continuity/universe/${universeId}`;
const input = {
  name: 'Rear tire', type: 'state_transition', description: 'The rear tire stays flat',
  dimensions: '27 inches', negatives: [{ id: randomUUID(), text: 'No sparks' }], referenceImages: [],
};
const binding = { range: { kind: 'onward' }, fromSeconds: 1.25, override: null, muted: true };

afterAll(async () => {
  if (runDb) {
    await query("DELETE FROM continuity_shot_settings WHERE project_id = $1", [projectId]);
    await query("DELETE FROM continuity_reports WHERE project_id = $1", [projectId]);
    await query('DELETE FROM continuity_entities WHERE scope_id = ANY($1)', [[projectId, universeId]]);
    await query(`DELETE FROM record_audit WHERE (table_name = 'continuity_entities' AND row_snapshot->>'scope_id' = ANY($1))
      OR (table_name IN ('shot_continuity_bindings', 'continuity_shot_settings') AND row_snapshot->>'project_id' = $2)`, [[projectId, universeId], projectId]);
  }
  await close();
});

describe.skipIf(!runDb)('continuity ledger with PostgreSQL', () => {
  it('returns NOT_FOUND for reads and entity writes in an unknown universe', async () => {
    const path = `/api/continuity/universe/${randomUUID()}`;
    const responses = await Promise.all([
      request(app).get(path),
      request(app).post(`${path}/entities`).send(input),
      request(app).put(`${path}/entities/${randomUUID()}`).send(input),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    }
  });

  it('authors scoped entities and resolves, edits and removes ranged shot bindings', async () => {
    const created = await request(app).post(`${universePath}/entities`).send(input);
    expect(created.status).toBe(201);
    const { id } = created.body;
    const entityPath = `${universePath}/entities/${id}`;
    const bindingPath = (shot) => `${projectPath}/shots/${shot}/bindings/${id}`;
    expect(created.body).toMatchObject({ ...input, scope: { kind: 'universe', id: universeId } });
    expect((await request(app).get(projectPath)).body.entities).toEqual([created.body]);

    const edited = await request(app).put(entityPath).send({ ...input, dimensions: '26 inches' });
    expect(edited.body).toMatchObject({ id, dimensions: '26 inches' });
    expect((await request(app).put(bindingPath('shot-one')).send(binding)).status).toBe(200);
    expect((await request(app).get(`${projectPath}?shotId=shot-one`)).body.bindings).toEqual([
      { ...binding, entityId: id, shotId: 'shot-one' },
    ]);
    expect((await request(app).get(`${projectPath}?shotId=shot-two`)).body.bindings).toEqual([
      { ...binding, muted: false, fromSeconds: null, entityId: id, shotId: 'shot-one' },
    ]);
    const later = { range: { kind: 'shot' }, fromSeconds: null, override: { description: 'Spare wheel' }, muted: false };
    expect((await request(app).put(bindingPath('shot-two')).send(later)).status).toBe(200);
    expect((await request(app).get(`${projectPath}?shotId=shot-two`)).body.bindings).toEqual([
      { ...later, entityId: id, shotId: 'shot-two' },
    ]);
    expect((await request(app).delete(bindingPath('shot-two'))).status).toBe(204);
    expect((await request(app).delete(entityPath)).status).toBe(204);
    expect((await request(app).get(projectPath)).body).toMatchObject({ entities: [], bindings: [] });
    const audit = await query("SELECT table_name FROM record_audit WHERE record_id = $1 OR row_snapshot->>'entity_id' = $1", [id]);
    expect(audit.rows.map(row => row.table_name)).toEqual(expect.arrayContaining(['continuity_entities', 'shot_continuity_bindings']));
  });

  it('stores opt-ins and immutable reports against the exact clip', async () => {
    const shot = { kind: 'music-video', id: projectId, shotId: shotIds[0] };
    const path = `${projectPath}/shots/${shot.shotId}`;
    expect((await request(app).get(path)).body.settings).toBeNull();
    const settings = { providerId: 'example-vision', model: 'fixture-vlm', usePreviousFrame: true };
    const updated = await request(app).put(`${path}/settings`).send({ settings });
    expect(updated.status).toBe(200);
    expect((await request(app).get(path)).body.settings).toEqual(settings);
    const jobId = randomUUID();
    const assetId = randomUUID();
    const report = {
      jobId, assetId, status: 'warn', auditedAt: new Date().toISOString(), frames: [],
      error: 'No frames available',
    };
    await saveContinuityReport(shot, report);
    await saveContinuityReport(shot, { ...report, status: 'pass' });
    // A report saved without its facts' identity cannot say whether they changed since.
    expect((await request(app).get(`/api/continuity/assets/${assetId}`)).body).toEqual({ report, factsChanged: null });
    expect((await request(app).get(`/api/continuity/assets/${randomUUID()}`)).body).toEqual({ report: null, factsChanged: null });
    expect((await request(app).put(`${path}/settings`).send({ settings: null })).status).toBe(200);
    expect((await request(app).get(path)).body.settings).toBeNull();
  });

  it('rejects unknown fields, missing assets and invalid shot ranges at the route boundary', async () => {
    expect((await request(app).get(`${projectPath}?shotId=unknown`)).status).toBe(404);
    expect((await request(app).get(`${projectPath}?raw=1`)).status).toBe(400);
    expect((await request(app).post(`${projectPath}/entities`).send({ ...input, raw: 1 })).status).toBe(400);
    expect((await request(app).post(`${projectPath}/entities`).send({ ...input, referenceImages: ['../example.png'] })).status).toBe(400);
    const created = await request(app).post(`${projectPath}/entities`).send(input);
    expect(created.status).toBe(201);
    const path = `${projectPath}/shots/shot-two/bindings/${created.body.id}`;
    expect((await request(app).put(path).send({ ...binding, fromSeconds: 3 })).status).toBe(400);
    expect((await request(app).put(path).send({ ...binding, range: { kind: 'through', shotId: 'shot-one' } })).status).toBe(400);
    expect((await request(app).delete(`${projectPath}/entities/${created.body.id}`)).status).toBe(204);
  });
});
