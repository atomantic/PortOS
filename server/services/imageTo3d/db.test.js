import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as connection from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
vi.mock('./lastGoodResult.js', async (importOriginal) => ({
  ...(await importOriginal()),
  // Stand-in for the disk probe: only paths naming "kept" have a published file.
  isPublishedOnDisk: async (path) => typeof path === 'string' && path.includes('kept'),
}));

import { getModel, listGeneratingModelSummaries, listModels, listModelsPage, recoverInterruptedModels } from './db.js';

const health = await connection.checkHealth();
const runDb = requireDbOrSkip('image-to-3D summaries', health.connected, health.error);

describe.skipIf(!runDb)('image-to-3D activity projection', () => {
  beforeAll(async () => {
    await connection.ensureSchema();
    await connection.query('DELETE FROM image_to_3d_models');
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await connection.query('DELETE FROM image_to_3d_models');
    await connection.close();
  });

  it('returns only live generating id/name/waitingFor rows in update order without hydrating gallery records', async () => {
    expect(await listGeneratingModelSummaries()).toEqual([]);

    const completed = Array.from({ length: 1000 }, (_, i) => ({
      id: `completed-${i}`, name: 'Example completed mesh', status: 'completed',
      updatedAt: '2026-01-01T00:00:00Z', deleted: false,
      runs: [{ output: 'Example generation history' }],
    }));
    const others = [
      { id: 'draft', status: 'draft' },
      { id: 'failed', status: 'failed' },
      { id: 'deleted', status: 'generating', deleted: true },
      { id: 'older', status: 'generating', updatedAt: '2026-01-02T00:00:00Z', name: '' },
      { id: 'newer', status: 'generating', updatedAt: '2026-01-03T00:00:00Z', waitingFor: 'Waiting for example to finish' },
    ].map((record) => ({
      name: 'Example mesh', updatedAt: '2026-01-01T00:00:00Z', deleted: false, ...record,
    }));
    await connection.query(
      `INSERT INTO image_to_3d_models (id, name, status, deleted, updated_at, data)
       SELECT value->>'id', value->>'name', value->>'status',
              (value->>'deleted')::boolean, (value->>'updatedAt')::timestamptz, value
       FROM jsonb_array_elements($1::jsonb)`,
      [JSON.stringify([...completed, ...others])],
    );

    const querySpy = vi.spyOn(connection, 'query');
    expect(await listGeneratingModelSummaries()).toEqual([
      { id: 'newer', name: 'Example mesh', waitingFor: 'Waiting for example to finish' },
      { id: 'older', name: '', waitingFor: null },
    ]);
    // A row-shape assertion alone would allow SELECT * followed by JS projection.
    expect(querySpy).toHaveBeenCalledExactlyOnceWith(
      `SELECT id, name, data->>'waitingFor' AS "waitingFor" FROM image_to_3d_models WHERE deleted = FALSE AND status = 'generating' ORDER BY updated_at DESC`,
    );
    querySpy.mockRestore();

    const gallery = await listModels();
    expect(gallery).toHaveLength(1004);
    expect(gallery.find((model) => model.id === 'completed-0')).toEqual(completed[0]);
    expect(await listModels({ includeDeleted: true })).toHaveLength(1005);

    const page = await listModelsPage({ limit: 10, offset: 5 });
    expect(page.items).toHaveLength(10);
    expect(page.total).toBe(1004);
  });

  it('boot recovery fails stuck rig/retarget runs without touching a ready mesh', async () => {
    await connection.query('DELETE FROM image_to_3d_models');
    const base = { name: 'Example mesh', updatedAt: '2026-01-01T00:00:00Z', deleted: false, assetPath: '/mesh.glb' };
    const records = [
      { ...base, id: 'rigging', status: 'ready', rig: { status: 'rigging', startedAt: 't' } },
      { ...base, id: 'both', status: 'ready', rig: { status: 'ready', rigId: 'r' }, retarget: { status: 'retargeting' } },
      { ...base, id: 'fine', status: 'ready', rig: { status: 'ready' } },
      { ...base, id: 'gone', status: 'ready', deleted: true, rig: { status: 'rigging' } },
    ];
    await connection.query(
      `INSERT INTO image_to_3d_models (id, name, status, deleted, updated_at, data)
       SELECT value->>'id', value->>'name', value->>'status',
              (value->>'deleted')::boolean, (value->>'updatedAt')::timestamptz, value
       FROM jsonb_array_elements($1::jsonb)`,
      [JSON.stringify(records)],
    );

    expect(await recoverInterruptedModels()).toEqual({ recovered: 2 });

    const rigging = await getModel('rigging');
    expect(rigging).toMatchObject({ status: 'ready', assetPath: '/mesh.glb' });
    expect(rigging.rig).toMatchObject({ status: 'failed', startedAt: 't' });
    expect(rigging.rig.error).toMatch(/interrupted by a server restart/);
    expect(rigging.rig.completedAt).toBeTruthy();

    const both = await getModel('both');
    expect(both.rig.status).toBe('ready');
    expect(both.retarget).toMatchObject({ status: 'failed' });
    expect(both.retarget.error).toMatch(/interrupted by a server restart/);

    expect((await getModel('fine')).rig.status).toBe('ready');
    expect((await getModel('gone', { includeDeleted: true })).rig.status).toBe('rigging');
  });

  it('boot recovery restores the earlier result of an interrupted or failed attempt (#23656)', async () => {
    await connection.query('DELETE FROM image_to_3d_models');
    const base = { name: 'Example mesh', updatedAt: '2026-01-01T00:00:00Z', deleted: false };
    const records = [
      { ...base, id: 'rerender', status: 'generating', assetPath: '/kept/model.glb', generationOperationId: 'op', runs: [{ operationId: 'op', status: 'running' }] },
      { ...base, id: 'first', status: 'generating', assetPath: null, generationOperationId: 'op', runs: [] },
      { ...base, id: 'legacy', status: 'failed', assetPath: '/kept/model.glb', error: 'old failure', rig: { status: 'failed', rigId: 'r', assetPath: '/kept/rig.glb', error: 'refused' } },
      { ...base, id: 'lost', status: 'failed', assetPath: '/gone/model.glb', error: 'old failure' },
      { ...base, id: 'rerig', status: 'ready', assetPath: '/kept/model.glb', rig: { status: 'rigging', rigId: 'r', assetPath: '/kept/rig.glb' }, retarget: { status: 'retargeting', retargetId: 't', clipFile: 'a.glb', assetPath: '/kept/t.glb' } },
    ];
    await connection.query(
      `INSERT INTO image_to_3d_models (id, name, status, deleted, updated_at, data)
       SELECT value->>'id', value->>'name', value->>'status',
              (value->>'deleted')::boolean, (value->>'updatedAt')::timestamptz, value
       FROM jsonb_array_elements($1::jsonb)`,
      [JSON.stringify(records)],
    );

    expect(await recoverInterruptedModels()).toEqual({ recovered: 4 });

    expect(await getModel('rerender')).toMatchObject({ status: 'ready', assetPath: '/kept/model.glb', generationOperationId: null });
    expect((await getModel('rerender')).error).toMatch(/interrupted by a server restart/);
    expect(await getModel('first')).toMatchObject({ status: 'failed' });
    expect(await getModel('legacy')).toMatchObject({ status: 'ready', error: 'old failure', rig: { status: 'ready', rigId: 'r' } });
    expect((await getModel('lost')).status).toBe('failed');
    const rerig = await getModel('rerig');
    expect(rerig.rig).toMatchObject({ status: 'ready', rigId: 'r', assetPath: '/kept/rig.glb' });
    expect(rerig.rig.error).toMatch(/interrupted/);
    expect(rerig.retarget).toMatchObject({ status: 'ready', retargetId: 't', clipFile: 'a.glb' });
  });
});
