/** Records on a Brain thread that a project was made from a Brain or Catalog record, so each side can show the other. */

import { isTerminalThreadStatus } from '../../lib/brainThreads.js';
import { canonicalThreadRefKind } from '../../lib/threadRefKinds.js';
import { isLinkNextAction } from '../../lib/brain/developTargets.js';
import * as brainStorage from './brainStorage.js';

export const sameRef = (a, b) => canonicalThreadRefKind(a?.kind) === canonicalThreadRefKind(b?.kind) && a?.id === b?.id;

/** Whether a thread of any status links `ref` to a record of `kind`. */
export async function hasLinkedRecord(ref, kind) {
  return (await brainStorage.getThreadListRows()).some(({ refs }) => Array.isArray(refs)
    && refs.some((other) => sameRef(other, ref)) && refs.some((other) => canonicalThreadRefKind(other?.kind) === kind));
}

/**
 * An open thread that already holds `sourceRef` gets `targetRef` added; without one, a new
 * thread holds both, already done when `nextAction` is ''. `canJoin(refs)` can turn an open
 * thread down. Resolves `{ thread, created }`.
 */
export async function linkThroughThread({ sourceRef, targetRef, title, tags = [], nextAction, canJoin = () => true, reuseExact = false }) {
  const rows = await brainStorage.getThreadListRows();
  // Reopening an explicitly saved catalog entry must not produce another done thread.
  if (reuseExact) {
    const exact = rows.find(thread => Array.isArray(thread.refs) && thread.refs.some(ref => sameRef(ref, sourceRef))
      && thread.refs.some(ref => sameRef(ref, targetRef)));
    const thread = exact && await brainStorage.getById('threads', exact.id);
    if (thread) return { thread, created: false };
  }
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

// Does the thread still hold only what `linkThroughThread` wrote? A thread the user gave a title, a note, a date or a next step is theirs.
function isLinkOnly(thread, targetRef) {
  const source = thread.refs.find((ref) => !sameRef(ref, targetRef));
  return thread.refs.length === 2 && thread.title === source?.label && !thread.notes && !thread.waitingOn && !thread.dueAt && !thread.pinned
    && (thread.nextAction ? isLinkNextAction(thread.nextAction) : isTerminalThreadStatus(thread.status));
}

async function readLinkingThreads(...wanted) {
  const rows = (await brainStorage.getThreadListRows()).filter(({ refs }) => Array.isArray(refs) && wanted.every((ref) => refs.some((other) => sameRef(other, ref))));
  return (await Promise.all(rows.map(({ id }) => brainStorage.getById('threads', id)))).filter(Boolean);
}

/** Take `linkThroughThread` back: a thread that only recorded this link goes, any other just loses `targetRef`. Resolves whether there was a link. */
export async function unlinkFromThreads({ sourceRef, targetRef }) {
  const threads = await readLinkingThreads(sourceRef, targetRef);
  for (const thread of threads) {
    if (isLinkOnly(thread, targetRef)) await brainStorage.remove('threads', thread.id);
    else await brainStorage.updateWith('threads', thread.id, ({ refs }) => ({ refs: refs.filter((ref) => !sameRef(ref, targetRef)) }));
  }
  return threads.length > 0;
}

/** A deleted project leaves no to-do behind: removes the threads that only recorded an idea's link to it. */
export async function dropLinksTo(targetRef) {
  for (const thread of await readLinkingThreads(targetRef)) {
    if (isLinkOnly(thread, targetRef)) await brainStorage.remove('threads', thread.id);
  }
}

/** Two records became one: threads on `fromRef` now hold `intoRef`. */
export async function repointThreads(fromRef, intoRef) {
  for (const { id } of await readLinkingThreads(fromRef)) {
    await brainStorage.updateWith('threads', id, ({ refs }) => ({
      refs: refs.some((ref) => sameRef(ref, intoRef)) ? refs.filter((ref) => !sameRef(ref, fromRef))
        : refs.map((ref) => (sameRef(ref, fromRef) ? { ...ref, ...intoRef } : ref)),
    }));
  }
}
