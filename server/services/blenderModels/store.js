/**
 * PostgreSQL store for Blender model records (issue #17874).
 *
 * Storage: `db-primary` (`blender_models`) — machine-local, never federated: the
 * source and builds are host files. The full record lives in `data` JSONB;
 * name/status/timestamps/deleted are mirrored columns for list queries and
 * audit triggers. The record holds the build index (`builds`, newest last),
 * `publishedBuildId` and the last completed build's `describe()`; the files stay
 * under data/blender-models/<id>/. Every committed change emits
 * `blender-model:changed` with the id only.
 */
import { randomUUID } from 'node:crypto';
import { query } from '../../lib/db.js';
import { createJsonRowStore } from '../modelStore.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';

export const BLENDER_MODEL_CHANGED = 'blender-model:changed';

/** The mirrored status column: a running build wins, then a published one. */
export const blenderModelStatus = (model) => (
  (model.builds || []).some((build) => build.status === 'running') ? 'building' : model.publishedBuildId ? 'published' : 'draft'
);

export const announceBlenderModel = (id) => modelLifecycleEvents.emit(BLENDER_MODEL_CHANGED, { id });

const store = createJsonRowStore({
  table: 'blender_models',
  label: 'Blender model',
  changedEvent: BLENDER_MODEL_CHANGED,
  deriveStatus: blenderModelStatus,
  orderBy: 'updated_at DESC, id ASC',
  // What the library cards read; never the build history.
  summary: { keys: ['description', 'publishedBuildId', 'createdAt', 'updatedAt'] },
});

export const { getModel, mutateModel } = store;

export async function listModels(options) {
  return store.listModels(options);
}

export async function createModel({ name, description = '' }) {
  const now = new Date().toISOString();
  const model = {
    id: `bmodel-${randomUUID()}`,
    schemaVersion: 1,
    name,
    description,
    status: 'draft',
    publishedBuildId: null,
    describe: null,
    builds: [],
    createdAt: now,
    updatedAt: now,
    deleted: false,
    deletedAt: null,
  };
  await store.insertRecord(model);
  return model;
}

/** Ids of live records that still say a build is running. */
export async function listBuildingModelIds() {
  const result = await query("SELECT id FROM blender_models WHERE deleted = FALSE AND status = 'building'");
  return result.rows.map((row) => row.id);
}
