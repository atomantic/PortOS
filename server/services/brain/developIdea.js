/**
 * Develop a Brain idea, Catalog idea ingredient or kept Idea Workbench draft into a
 * screenplay, Music Video, Storyboard or Story Builder story (#24598, #24711, #24905),
 * or link it to an existing project of one of those kinds (`targetId`).
 *
 * No model call: the target is created from the source's own text, carried over
 * exactly, and a Brain thread records the link both ways (`refs: [source, target]`).
 * A Workbench draft seeds the target from its output but threads against its parent
 * idea, so "Developed as" shows on the idea. The source is never modified. A source
 * (or an existing `targetId`) that does not resolve throws 404 before anything is created.
 * Linking a project that needs nothing from the user (finished, or in an autonomous run)
 * records the link as a done thread, so it adds nothing to Today's Actions.
 * `undevelopIdea` takes a link back; the project itself stays.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { DEVELOP_TARGETS } from '../../lib/brain/developTargets.js';
import { brainIdeaText, catalogIdeaText } from '../../lib/brain/ideaText.js';
import * as brainStorage from './brainStorage.js';
import { linkThroughThread, unlinkFromThreads } from './threadLinks.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { linkIngredientToRef, unlinkIngredientFromRef } from '../catalogDB/refs.js';
import { catalogReferenceRole } from '../../lib/catalog/catalogTypes.js';
import { createStoryboard } from '../storyboards/index.js';
import { createWork, saveDraftBody } from '../writersRoom/local.js';
import { createProject } from '../musicVideo/projects/projects.js';
import { createStorySession, SEED_MAX, TITLE_MAX } from '../storyBuilder/crud.js';
import { resolveThreadRefs } from '../threadRefs.js';
import { readSketch } from '../creativeSketches/store.js';
import { remainingAction } from './ideaProjects.js';

const THREAD_TAGS_MAX = 50;
const THREAD_TAG_MAX_CHARS = 50;
// Thread-schema-safe copy of a source's tags: trimmed, de-duplicated strings within the thread limits.
const cleanTags = (tags) => [...new Set((Array.isArray(tags) ? tags : [])
  .filter((tag) => typeof tag === 'string').map((tag) => tag.trim().slice(0, THREAD_TAG_MAX_CHARS)).filter(Boolean))].slice(0, THREAD_TAGS_MAX);

const clip = (text, max) => String(text ?? '').trim().slice(0, max);
// Music Video `concept.prompt` limit; a longer seed is cut and the cut is reported to the caller.
const CONCEPT_PROMPT_LIMIT = 8000;
const DRAFT_SEEDABLE = ['ready', 'kept'];
const notFound = () => new ServerError('Source not found', { status: 404, code: 'NOT_FOUND' });

// Resolve the source to its display title and the idea's text.
async function loadSource({ kind, id }) {
  if (kind === 'brain.workbench-draft') {
    const draft = await readSketch(id);
    if (!DRAFT_SEEDABLE.includes(draft.status) || !draft.output?.trim()) {
      throw new ServerError('Only a ready or kept draft with text can be developed.', { status: 409, code: 'IDEA_DRAFT_NOT_READY' });
    }
    // The thread is about the idea, not the draft: the draft's id is not a ref kind. A parent that is gone
    // would thread a dead ref, so it is a 404; the idea also supplies the tags the draft does not carry.
    const idea = await brainStorage.getById('ideas', draft.idea_id);
    if (!idea) throw notFound();
    return { title: draft.title, text: draft.output, tags: cleanTags(idea.tags), threadRef: { kind: 'brain.idea', id: draft.idea_id } };
  }
  if (kind === 'brain.idea') {
    const idea = await brainStorage.getById('ideas', id);
    if (!idea) throw notFound();
    return { title: idea.title, text: brainIdeaText(idea), tags: cleanTags(idea.tags) };
  }
  const ingredient = await getIngredient(id);
  if (!ingredient || ingredient.type !== 'idea') throw notFound();
  return {
    title: ingredient.name,
    text: catalogIdeaText(ingredient),
    tags: cleanTags(ingredient.tags),
    universeId: ingredient.owningUniverse?.id || null,
    ingredient: { id: ingredient.id, type: ingredient.type },
  };
}

// An existing project to link instead of creating one: 404 when the id does not resolve for the target's kind.
async function resolveExistingTarget(target, targetId) {
  const { refKind } = DEVELOP_TARGETS[target];
  const [hit] = await resolveThreadRefs([{ kind: refKind, id: targetId }]);
  if (!hit?.resolved) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  return { id: targetId, label: hit.label, openPath: hit.url, truncated: null, nextAction: await remainingAction(target, targetId) };
}

async function createTarget(target, { title, text: body, universeId, ingredient }) {
  if (target === 'story-builder') {
    const session = await createStorySession({
      title: clip(title, TITLE_MAX) || 'Untitled idea',
      seedIdea: body,
      ...(universeId ? { universeId } : {}),
      ...(ingredient ? { catalogIngredientIds: [ingredient.id] } : {}),
    });
    return {
      id: session.id,
      label: session.title,
      openPath: `/story-builder/${encodeURIComponent(session.id)}/idea`,
      truncated: body.length > SEED_MAX ? { field: 'seedIdea', limit: SEED_MAX, length: body.length } : null,
    };
  }
  if (target === 'screenplay') {
    const work = await createWork({ title: clip(title, 300) || 'Untitled idea', kind: 'screenplay', ...(universeId ? { universeId } : {}) });
    // The body is an action paragraph; no screenplay element syntax is invented.
    if (body) await saveDraftBody(work.id, body);
    return { id: work.id, label: work.title, openPath: `/film/${encodeURIComponent(work.id)}`, truncated: null };
  }
  if (target === 'storyboard') {
    const board = await createStoryboard({
      name: clip(title, 200) || 'Untitled idea',
      ...(body ? { plot: body } : {}),
      ...(universeId ? { universeId } : {}),
    });
    return { id: board.id, label: board.name, openPath: `/storyboards/${encodeURIComponent(board.id)}`, truncated: null };
  }
  const full = body.trim();
  const project = await createProject({
    name: clip(title, 200) || 'Untitled idea',
    ...(full ? { concept: { prompt: clip(full, CONCEPT_PROMPT_LIMIT), ...(universeId ? { universeId } : {}) } }
      : universeId ? { concept: { universeId } } : {}),
  });
  return {
    id: project.id,
    label: project.name,
    openPath: `/music-video/${encodeURIComponent(project.id)}/setup`,
    truncated: full.length > CONCEPT_PROMPT_LIMIT ? { field: 'concept.prompt', limit: CONCEPT_PROMPT_LIMIT, length: full.length } : null,
  };
}

export async function developIdea({ source, target, targetId }) {
  const loaded = await loadSource(source);
  const { refKind: targetKind, nextAction: firstAction } = DEVELOP_TARGETS[target];
  const created = targetId ? await resolveExistingTarget(target, targetId) : await createTarget(target, loaded);
  const nextAction = created.nextAction ?? firstAction;
  // Record the development on the Catalog idea so its usage and "Used in" reflect it.
  if (loaded.ingredient) {
    await linkIngredientToRef(loaded.ingredient.id, targetKind, created.id, catalogReferenceRole(loaded.ingredient.type, targetKind));
  }
  const { kind: refKind, id: refId } = loaded.threadRef ?? source;
  const sourceRef = { kind: refKind, id: refId, label: clip(loaded.title, 200) || refId };
  const targetRef = { kind: targetKind, id: created.id, label: clip(created.label, 200) || created.id };

  const { thread, created: threadCreated } = await linkThroughThread({
    sourceRef,
    targetRef,
    title: clip(loaded.title, 200) || refId,
    tags: loaded.tags,
    nextAction,
  });
  console.log(`🧵 Developed ${source.kind} as ${target}; ${threadCreated ? 'created thread' : 'added ref to thread'} ${thread.id}`);
  return { thread, created: threadCreated, truncated: created.truncated, target: { ...targetRef, openPath: created.openPath } };
}

/** Unlink a Brain or Catalog idea (`source`) from the project `ref: { kind, id }`; resolves `{ unlinked }`. */
export async function undevelopIdea({ source, ref }) {
  if (source.kind === 'catalog.ingredient') await unlinkIngredientFromRef(source.id, ref.kind, ref.id, catalogReferenceRole('idea', ref.kind));
  return { unlinked: await unlinkFromThreads({ sourceRef: source, targetRef: ref }) };
}
