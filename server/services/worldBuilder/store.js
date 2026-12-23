/**
 * PostgreSQL store for World Projects (issue #25617).
 *
 * Storage: `db-primary` (`world_projects`) — machine-local, never federated: a
 * project points at Blender models and scene files on this host. The full
 * record lives in `data` JSONB; name/status/timestamps/deleted are mirrored
 * columns for list queries and audit triggers. Files a later stage makes belong
 * under data/world-builder/<id>/. Every committed change emits
 * `world-project:changed` with the id only.
 */
import { randomUUID } from 'node:crypto';
import { DEFAULT_WORLD_DEPTH_PROVIDER, worldProjectSchema } from '../../lib/worldBuilder/worldBuilderValidation.js';
import { createJsonRowStore } from '../modelStore.js';

const worldProjectStatus = (project) => (project.runs.some((run) => run.status === 'running') ? 'running' : 'idle');

const store = createJsonRowStore({
  table: 'world_projects',
  label: 'World Project',
  changedEvent: 'world-project:changed',
  deriveStatus: worldProjectStatus,
  orderBy: 'updated_at DESC, id ASC',
  summary: { keys: ['description', 'createdAt', 'updatedAt'] },
});

export const { getModel: getWorldProject, deleteModel: deleteWorldProject } = store;

/** Live projects as list rows, newest change first. */
export const listWorldProjects = () => store.listModels({ summary: true });

// Checked, not parsed: the record is stored as built, so a field this version does not know survives.
function checked(project) {
  worldProjectSchema.parse(project);
  return project;
}

export async function createWorldProject({ name, description = '', depthProvider = DEFAULT_WORLD_DEPTH_PROVIDER }) {
  const now = new Date().toISOString();
  return store.insertRecord(checked({
    id: `world-${randomUUID()}`,
    schemaVersion: 1,
    name,
    description,
    status: 'idle',
    depthProvider,
    style: { universeId: null, moodBoardId: null, styleSnapshot: null },
    concepts: [],
    assets: [],
    scenes: [],
    roles: {},
    runs: [],
    shots: [],
    createdAt: now,
    updatedAt: now,
    deleted: false,
    deletedAt: null,
  }));
}

/** Change a project under its row lock. A record that fails the schema is not written. */
export const mutateWorldProject = (id, mutate) => store.mutateModel(id, (current) => checked(mutate(current)));
