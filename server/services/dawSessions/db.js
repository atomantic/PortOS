/** Persist machine-local DAW sessions in PostgreSQL, locking each row during mutation. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { applySessionPatch, buildSession } from './logic.js';

export const { list, get, create, update, remove } = createLwwRecordDbBackend({
  kind: 'DAW session', table: 'daw_sessions', idPrefix: 'daw-', labelColumn: 'title',
  orderBy: 'created_at', emoji: '🎛️', build: buildSession, applyPatch: applySessionPatch,
  acceptsTransactionClient: true,
});
