import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as connection from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { getModel, recoverInterruptedModels } from './db.js';

const health = await connection.checkHealth();
const runDb = requireDbOrSkip('Three.js model recovery', health.connected, health.error);

const insert = (record) => connection.query(
  `INSERT INTO threejs_models (id, name, status, deleted, updated_at, data)
   VALUES ($1, $2, $3, FALSE, now(), $4::jsonb)`,
  [record.id, record.name, record.status, JSON.stringify(record)],
);

describe.skipIf(!runDb)('threejs model interrupted-run recovery', () => {
  beforeAll(async () => {
    await connection.ensureSchema();
    await connection.query('DELETE FROM threejs_models');
  });
  afterAll(async () => {
    await connection.query('DELETE FROM threejs_models');
    await connection.close();
  });

  it('keeps a spec-holding model ready, fails a spec-less one, and repairs corrupted failed rows', async () => {
    const base = { name: 'Example', deleted: false, runs: [] };
    await insert({ ...base, id: 'refine', status: 'generating', spec: { name: 'Example' }, generationOperationId: 'op' });
    await insert({ ...base, id: 'fresh', status: 'generating', spec: null, generationOperationId: 'op' });
    await insert({ ...base, id: 'corrupt', status: 'failed', spec: { name: 'Example' }, error: 'old' });
    await insert({ ...base, id: 'nospec', status: 'failed', spec: null, error: 'old' });

    expect(await recoverInterruptedModels()).toEqual({ recovered: 3 });

    expect(await getModel('refine')).toMatchObject({ status: 'ready', error: expect.stringContaining('restart') });
    expect(await getModel('fresh')).toMatchObject({ status: 'failed' });
    expect(await getModel('corrupt')).toMatchObject({ status: 'ready' });
    expect(await getModel('nospec')).toMatchObject({ status: 'failed', error: 'old' });
  });
});
