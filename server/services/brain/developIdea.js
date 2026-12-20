/**
 * Develop a Brain idea or Catalog idea ingredient into a screenplay or Music Video (#24598).
 *
 * No model call: the target is created from the source's own text, carried over
 * exactly, and a Brain thread records the link both ways (`refs: [source, target]`).
 * The source is never modified. A source that does not resolve throws 404 before
 * anything is created.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { isTerminalThreadStatus } from '../../lib/brainThreads.js';
import { canonicalThreadRefKind } from '../../lib/threadRefKinds.js';
import * as brainStorage from './brainStorage.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { createWork, saveDraftBody } from '../writersRoom/local.js';
import { createProject } from '../musicVideo/projects/projects.js';

const TARGETS = {
  screenplay: { refKind: 'work', nextAction: 'Write the opening scene' },
  'music-video': { refKind: 'music-video', nextAction: 'Choose the song' },
};

const clip = (text, max) => String(text ?? '').trim().slice(0, max);
const notFound = () => new ServerError('Source not found', { status: 404, code: 'NOT_FOUND' });

// Resolve the source to its display title and the idea's text, in the order the
// author wrote it: one-liner (or summary) first, then notes.
async function loadSource({ kind, id }) {
  if (kind === 'brain.idea') {
    const idea = await brainStorage.getById('ideas', id);
    if (!idea) throw notFound();
    return { title: idea.title, text: [idea.oneLiner, idea.notes] };
  }
  const ingredient = await getIngredient(id);
  if (!ingredient || ingredient.type !== 'idea') throw notFound();
  const payload = ingredient.payload || {};
  return { title: ingredient.name, text: [payload.summary ?? payload.description, payload.notes] };
}

async function createTarget(target, { title, text }) {
  const body = text.filter((part) => typeof part === 'string' && part.trim()).join('\n\n');
  if (target === 'screenplay') {
    const work = await createWork({ title: clip(title, 300) || 'Untitled idea', kind: 'screenplay' });
    // The body is an action paragraph; no screenplay element syntax is invented.
    if (body) await saveDraftBody(work.id, body);
    return { id: work.id, label: work.title, openPath: `/film/${encodeURIComponent(work.id)}` };
  }
  const project = await createProject({
    name: clip(title, 200) || 'Untitled idea',
    ...(body ? { concept: { prompt: clip(body, 8000) } } : {}),
  });
  return { id: project.id, label: project.name, openPath: `/music-video/${encodeURIComponent(project.id)}/setup` };
}

const sameRef = (a, b) => canonicalThreadRefKind(a?.kind) === canonicalThreadRefKind(b?.kind) && a?.id === b?.id;

export async function developIdea({ source, target }) {
  const loaded = await loadSource(source);
  const created = await createTarget(target, loaded);
  const sourceRef = { kind: source.kind, id: source.id, label: clip(loaded.title, 200) || source.id };
  const targetRef = { kind: TARGETS[target].refKind, id: created.id, label: clip(created.label, 200) || created.id };

  const rows = await brainStorage.getThreadListRows();
  const open = rows.find((thread) => !isTerminalThreadStatus(thread.status)
    && Array.isArray(thread.refs) && thread.refs.some((ref) => sameRef(ref, sourceRef)));

  if (open) {
    const thread = await brainStorage.updateWith('threads', open.id, (fresh) => {
      const refs = Array.isArray(fresh.refs) ? fresh.refs : [];
      return refs.some((ref) => sameRef(ref, targetRef)) ? {} : { refs: [...refs, targetRef] };
    });
    if (thread) {
      console.log(`🧵 Developed ${source.kind} as ${target}; added ref to thread ${thread.id}`);
      return { thread, created: false, target: { ...targetRef, openPath: created.openPath } };
    }
  }

  const thread = await brainStorage.create('threads', {
    title: clip(loaded.title, 200) || source.id,
    status: 'open',
    priority: 'normal',
    nextAction: TARGETS[target].nextAction,
    notes: '',
    waitingOn: '',
    dueAt: null,
    tags: [],
    pinned: false,
    refs: [sourceRef, targetRef],
    source: null,
    externalState: 'unknown',
    closedAt: null,
  });
  console.log(`🧵 Developed ${source.kind} as ${target}; created thread ${thread.id}`);
  return { thread, created: true, target: { ...targetRef, openPath: created.openPath } };
}
