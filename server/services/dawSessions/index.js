/**
 * Store and retrieve DAW sessions across the production and dev/test backends.
 *
 * Storage: `db-primary`, machine-local because sessions contain unpublished arrangements.
 */
import { createRecordStoreBackendSelector } from '../../lib/pgFileFacade.js';
import { ServerError } from '../../lib/errorHandler.js';
import { sessionSummary } from './logic.js';

const { selectBackend } = createRecordStoreBackendSelector({
  label: 'DAW sessions', loadFileBackend: () => import('./file.js'), loadDbBackend: () => import('./db.js'),
});

export async function listDawSessions() {
  return (await (await selectBackend()).list()).map(sessionSummary);
}
export async function getDawSession(id) {
  const session = await (await selectBackend()).get(id);
  if (!session) throw new ServerError('DAW session not found', { status: 404, code: 'NOT_FOUND' });
  return session;
}
export { selectBackend as prepareDawSessionsBackend };
export const createDawSession = async (input, options) => (await selectBackend()).create(input, options);
export const getDawImport = async (id, options) => (await selectBackend()).get(id, { ...options, includeDeleted: true });
export const createDawImport = async (input, options) => (await selectBackend()).createImported(input, options);
export const patchDawSession = async (id, patch, options) => (await selectBackend()).update(id, patch, options);
export const deleteDawSession = async (id) => (await selectBackend()).remove(id);
