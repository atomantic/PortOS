/**
 * Read a repo document with its content revision, and refuse a save that starts from another revision.
 *
 * An app's agents and updates change the same files the Documents and GSD editors open, so a save
 * names the revision its edit started from.
 */

import { readFile } from 'fs/promises';
import { ServerError } from '../errorHandler.js';
import { sha256Text } from '../fileCore.js';

/** `{ content, revision }` of the file at `path`, or null when it does not exist. */
export async function readRepoDocument(path) {
  const content = await readFile(path, 'utf-8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return content === null ? null : { content, revision: sha256Text(content) };
}

/**
 * Throw 409 `DOCUMENT_CHANGED` unless the file at `path` still has `baseRevision` (`null`: does not
 * exist yet). An omitted `baseRevision` skips the check, for callers that never read the file.
 */
export async function assertRepoDocumentRevision(path, baseRevision) {
  if (baseRevision === undefined) return;
  const revision = (await readRepoDocument(path))?.revision ?? null;
  if (revision !== baseRevision) {
    throw new ServerError('This document changed after you opened it, so nothing was saved', { status: 409, code: 'DOCUMENT_CHANGED' });
  }
}
