import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as connection from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { deleteWorldProject, getWorldProject, insertWorldProject, listWorldProjects, mutateWorldProject } from './store.js';

const health = await connection.checkHealth();
const runDb = requireDbOrSkip('World Project store', health.connected, health.error);

describe.skipIf(!runDb)('World Project store', () => {
  beforeAll(async () => {
    await connection.ensureSchema();
    await connection.query('DELETE FROM world_projects');
  });

  afterAll(async () => {
    await connection.query('DELETE FROM world_projects');
    await connection.close();
  });

  it('round-trips a project, announces each commit and hides a deleted one', async () => {
    const announced = [];
    const listener = (payload) => announced.push(payload);
    modelLifecycleEvents.on('world-project:changed', listener);
    const { id } = await insertWorldProject({ name: 'Reading room', description: 'A quiet room', depthProvider: 'gemini' });
    expect(await getWorldProject(id)).toMatchObject({ name: 'Reading room', depthProvider: 'gemini', concepts: [] });

    await mutateWorldProject(id, (current) => ({ ...current, name: 'Library' }));
    expect(await listWorldProjects()).toEqual([
      { id, name: 'Library', status: 'idle', description: 'A quiet room', createdAt: expect.any(String), updatedAt: expect.any(String) },
    ]);

    // A record that fails the schema rolls back and is not announced.
    await expect(mutateWorldProject(id, (current) => ({ ...current, depthProvider: 'depth-api' }))).rejects.toThrow();
    expect((await getWorldProject(id)).depthProvider).toBe('gemini');

    await deleteWorldProject(id);
    expect(await getWorldProject(id)).toBeNull();
    expect(await listWorldProjects()).toEqual([]);
    modelLifecycleEvents.off('world-project:changed', listener);
    expect(announced).toEqual([{ id }, { id }, { id }]);
  });

  it('keeps both of two overlapping changes', async () => {
    const { id } = await insertWorldProject({ name: 'Studio', depthProvider: 'gemini' });
    await Promise.all([
      mutateWorldProject(id, (current) => ({ ...current, name: 'Workshop' })),
      mutateWorldProject(id, (current) => ({ ...current, description: 'North light' })),
    ]);
    expect(await getWorldProject(id)).toMatchObject({ name: 'Workshop', description: 'North light' });
  });

  it('reads a v1 record in the current shape and saves it so on the next change', async () => {
    const { id } = await insertWorldProject({ name: 'Attic', depthProvider: 'gemini' });
    await connection.query(`UPDATE world_projects SET data = data || '{"schemaVersion":1,"depthProvider":"local"}'::jsonb WHERE id = $1`, [id]);
    expect(await getWorldProject(id)).toMatchObject({ schemaVersion: 2, depthProvider: 'local-depth', concepts: [] });
    await mutateWorldProject(id, (current) => ({ ...current, name: 'Loft' }));
    const { rows } = await connection.query('SELECT data FROM world_projects WHERE id = $1', [id]);
    expect(rows[0].data).toMatchObject({ schemaVersion: 2, depthProvider: 'local-depth', name: 'Loft' });
  });
});
