/** Persist DAW sessions in the file backend with one write queue for the shared collection. */
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { createLwwRecordFileBackend } from '../../lib/lwwRecordStore.js';
import { applySessionPatch, buildSession, normalizeSessionRecord, sessionSummary } from './logic.js';

const store = createLwwRecordFileBackend({
  kind: 'DAW session', filePath: join(PATHS.data, 'daw-sessions.json'), idPrefix: 'daw-', labelColumn: 'title',
  orderBy: 'createdAt', emoji: '🎛️', build: buildSession, applyPatch: applySessionPatch, sanitize: normalizeSessionRecord,
});
const write = createFileWriteQueue();

export const { list, get } = store;
export async function listSummaries({ includeDeleted = false } = {}) {
  const records = await store.list({ includeDeleted });
  if (!includeDeleted) return records.map(sessionSummary);
  return records.map((record) => (
    record.deleted ? { id: record.id, deleted: true } : { ...sessionSummary(record), deleted: false }
  ));
}
export const create = (input) => write(() => store.create(input));
export const createIfAbsent = (record) => write(() => store.createIfAbsent(record));
export const update = (id, patch) => write(() => store.update(id, patch));
export const remove = (id) => write(() => store.remove(id));
