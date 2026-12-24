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
import { WORLD_PROJECT_SCHEMA_VERSION, upgradeWorldProject, worldProjectSchema } from '../../lib/worldBuilder/worldBuilderValidation.js';
import { createJsonRowStore } from '../modelStore.js';

const worldProjectStatus = (project) => (project.runs.some((run) => run.status === 'running') ? 'running' : 'idle');

const store = createJsonRowStore({
  table: 'world_projects',
  label: 'World Project',
  changedEvent: 'world-project:changed',
  deriveStatus: worldProjectStatus,
  orderBy: 'updated_at DESC, id ASC',
  summary: { keys: ['description', 'createdAt', 'updatedAt', 'concepts', 'schemaVersion'] },
});

export const { deleteModel: deleteWorldProject } = store;

/** A project in the current shape; an older record is upgraded as read and saved so on its next change. */
export const getWorldProject = async (id) => upgradeWorldProject(await store.getModel(id));

/** Live projects as list rows, newest change first. */
export async function listWorldProjects({ cards = false } = {}) {
  const rows = await store.listModels({ summary: true });
  const summaries = rows.map(({ concepts, schemaVersion, ...summary }) => cards
    ? { ...summary, concepts: schemaVersion >= 2 ? concepts : [] } : summary);
  if (!cards) return summaries;
  const { worldCards } = await import('./worldCards.js');
  return worldCards(summaries);
}

/** Every live project in full and in the current shape, for questions across worlds (which uses a model). */
export const listWorldProjectRecords = async () => (await store.listModels()).map(upgradeWorldProject);

// Checked, not parsed: the record is stored as built, so a field this version does not know survives.
function checked(project) {
  worldProjectSchema.parse(project);
  return project;
}

/** Write a new, empty project; `createWorldProject` in projects.js fills in what the person left out. */
export async function insertWorldProject({ name, description = '', depthProvider, agent = null }) {
  const now = new Date().toISOString();
  return store.insertRecord(checked({
    id: `world-${randomUUID()}`,
    schemaVersion: WORLD_PROJECT_SCHEMA_VERSION,
    name,
    description,
    status: 'idle',
    depthProvider,
    style: { universeId: null, moodBoardId: null, styleSnapshot: null },
    concepts: [],
    assets: [],
    scenes: [],
    agent,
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
export const mutateWorldProject = (id, mutate) => store.mutateModel(id, (current) => checked(mutate(upgradeWorldProject(current))));

// Item creation and linking share the project lock and commit, including the first picture's media row.
export const mutateWorldWithCatalog = (id, mutate) => store.mutateModel(id, async (current, client) =>
  checked(await mutate(upgradeWorldProject(current), client)));
