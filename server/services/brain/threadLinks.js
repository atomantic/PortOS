/** Records on a Brain thread that a project was made from a Brain or Catalog record, so each side can show the other. */

import { isTerminalThreadStatus } from '../../lib/brainThreads.js';
import { canonicalThreadRefKind } from '../../lib/threadRefKinds.js';
import * as brainStorage from './brainStorage.js';

export const sameRef = (a, b) => canonicalThreadRefKind(a?.kind) === canonicalThreadRefKind(b?.kind) && a?.id === b?.id;

/** Whether a thread of any status links `ref` to a record of `kind`. */
export async function hasLinkedRecord(ref, kind) {
  return (await brainStorage.getThreadListRows()).some(({ refs }) => Array.isArray(refs)
    && refs.some((other) => sameRef(other, ref)) && refs.some((other) => canonicalThreadRefKind(other?.kind) === kind));
}

/**
 * An open thread that already holds `sourceRef` gets `targetRef` added; without one, a new
 * thread holds both, already done when `nextAction` is ''. `canJoin(refs)` can turn an open thread down. Resolves `{ thread, created }`.
 */
export async function linkThroughThread({ sourceRef, targetRef, title, tags = [], nextAction, canJoin = () => true }) {
  const rows = await brainStorage.getThreadListRows();
  const open = rows.find((thread) => !isTerminalThreadStatus(thread.status)
    && Array.isArray(thread.refs) && thread.refs.some((ref) => sameRef(ref, sourceRef)) && canJoin(thread.refs));
  if (open) {
    const thread = await brainStorage.updateWith('threads', open.id, (fresh) => {
      const refs = Array.isArray(fresh.refs) ? fresh.refs : [];
      return refs.some((ref) => sameRef(ref, targetRef)) ? {} : { refs: [...refs, targetRef] };
    });
    if (thread) return { thread, created: false };
  }
  const thread = await brainStorage.create('threads', {
    title,
    status: nextAction ? 'open' : 'done',
    priority: 'normal',
    nextAction,
    notes: '',
    waitingOn: '',
    dueAt: null,
    tags,
    pinned: false,
    refs: [sourceRef, targetRef],
    source: null,
    externalState: 'unknown',
    closedAt: nextAction ? null : new Date().toISOString(),
  });
  return { thread, created: true };
}
