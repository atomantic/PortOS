/**
 * Store and retrieve DAW sessions across the production and dev/test backends.
 *
 * Storage: `db-primary`, machine-local because sessions contain unpublished arrangements.
 */
import { createRecordStoreBackendSelector } from '../../lib/pgFileFacade.js';
import { ServerError } from '../../lib/errorHandler.js';
import { afterMusicCommit } from '../musicMembershipMutation.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';
import { applySessionEdits, createSessionMutation, sessionRevision, summarizeEditOp } from './logic.js';

const { selectBackend } = createRecordStoreBackendSelector({
  label: 'DAW sessions', loadFileBackend: () => import('./file.js'), loadDbBackend: () => import('./db.js'),
});

export async function listDawSessions() {
  return (await selectBackend()).listSummaries();
}
export async function getDawSession(id) {
  const session = await (await selectBackend()).get(id);
  if (!session) throw new ServerError('DAW session not found', { status: 404, code: 'NOT_FOUND' });
  return session;
}
export { selectBackend as prepareDawSessionsBackend };

/** Tell open pages about a saved session, once the transaction it was written in commits. Sessions stay on this machine, so nothing is pushed to peers. */
function announce(session, { deleted = false } = {}) {
  const meta = !deleted && Number.isInteger(session?.revision) && session.revision >= 1
    ? { revision: session.revision, ...(session.lastExternalEdit ? { lastExternalEdit: session.lastExternalEdit } : {}) }
    : undefined;
  afterMusicCommit(() => emitRecordInvalidated('dawSession', session.id, { deleted, ...(meta ? { meta } : {}) }));
  return session;
}
export const createDawSession = async (input, options) => announce(await (await selectBackend()).create(input, options));
/** Create the session under its stable id. A deleted one is replaced at a higher revision; a live one is returned. */
export async function createDawSessionUnlessLive(record) {
  const backend = await selectBackend();
  let session = await backend.createIfAbsent(record);
  if (session.deleted) {
    session = await backend.replaceIfDeleted(record.id, (deleted) => ({ ...record, revision: sessionRevision(deleted) + 1 }));
  }
  return announce(session);
}
export const getDawImport = async (id, options) => (await selectBackend()).get(id, { ...options, includeDeleted: true });
export const createDawImport = async (input, options) => announce(await (await selectBackend()).createImported(input, options));
export async function patchDawSession(id, patch, options = {}) {
  const { expectedRevision, editClient, editOp, ...backendOptions } = options;
  const hasMutationMeta = expectedRevision !== undefined || editClient !== undefined || editOp !== undefined;
  const change = hasMutationMeta
    ? createSessionMutation(patch, { expectedRevision, editClient, editOp, clearExternalEdit: typeof patch !== 'function' && !editClient })
    : patch;
  return announce(await (await selectBackend()).update(id, change, backendOptions));
}
export async function applyDawEdits(id, { expectedRevision, client, edits }, options = {}) {
  const mutation = createSessionMutation(
    (current) => applySessionEdits(current, edits),
    { expectedRevision, editClient: client, editOp: summarizeEditOp(edits), clearExternalEdit: !client },
  );
  return announce(await (await selectBackend()).update(id, mutation, options));
}
/** The only write that clears `importedCodeInert`. Trust is local to this install and starts nothing. */
export const trustImportedDawSource = (id) => patchDawSession(id, (current) => {
  if (current.importedCodeInert !== true || !current.bundleImport) {
    throw new ServerError('This project has no inert imported source to trust', { status: 409, code: 'DAW_SOURCE_NOT_INERT' });
  }
  return { importedCodeInert: false };
});
export const deleteDawSession = async (id) => announce(await (await selectBackend()).remove(id), { deleted: true });
