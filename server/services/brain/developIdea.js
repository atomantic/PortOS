/**
 * Develop a Brain idea, a Catalog idea ingredient or a creative sketch into a screenplay, Music Video,
 * Storyboard or Story Builder story (#24598, #24905), or link it to an existing project of one of those
 * kinds (`targetId`). A sketch can also become a mood board, a track or a Catalog idea (#25740).
 *
 * No model call: developTarget.js creates the target from the source's own text, carried over
 * exactly, and the media a sketch already has. A Brain thread records the link both ways
 * (`refs: [source, target]`). A sketch of a Brain idea threads against that idea, so "Developed as"
 * shows on the idea too; any other sketch is its own ref. The source is never modified, but a new
 * sketch becomes kept. A source (or an existing `targetId`) that does not resolve throws 404 before
 * anything is created.
 * Linking a project that needs nothing from the user (finished, or in an autonomous run)
 * records the link as a done thread, so it adds nothing to Today's Actions.
 * `undevelopIdea` takes a link back; the project itself stays.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { DEVELOP_TARGETS, isDevelopedRef } from '../../lib/brain/developTargets.js';
import { brainIdeaText, catalogIdeaText } from '../../lib/brain/ideaText.js';
import * as brainStorage from './brainStorage.js';
import { linkThroughThread, sameRef, unlinkFromThreads } from './threadLinks.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { linkIngredientToRef, unlinkIngredientFromRef } from '../catalogDB/refs.js';
import { catalogReferenceRole } from '../../lib/catalog/catalogTypes.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { resolveThreadRefs } from '../threadRefs.js';
import { decideSketch, readSketch } from '../creativeSketches/store.js';
import { clip, createDevelopTarget } from './developTarget.js';
import { remainingAction } from './ideaProjects.js';

const THREAD_TAGS_MAX = 50;
const THREAD_TAG_MAX_CHARS = 50;
// Thread-schema-safe copy of a source's tags: trimmed, de-duplicated strings within the thread limits.
const cleanTags = (tags) => [...new Set((Array.isArray(tags) ? tags : [])
  .filter((tag) => typeof tag === 'string').map((tag) => tag.trim().slice(0, THREAD_TAG_MAX_CHARS)).filter(Boolean))].slice(0, THREAD_TAGS_MAX);

const SKETCH_SEEDABLE = ['ready', 'kept'];
const notFound = () => new ServerError('Source not found', { status: 404, code: 'NOT_FOUND' });

// What a sketch already has and the user did not delete: its picture, clip or tune, and the mood boards it started from.
async function sketchMedia({ media_key: mediaKey, seed }) {
  const [, type, ref] = /^(image|video|track):(.+)$/.exec(mediaKey ?? '') ?? [];
  const boardIds = (seed?.refs ?? []).filter((source) => source.kind === 'mood-board').map((source) => source.id);
  const { getBoard } = boardIds.length ? await import('../moodBoard/index.js') : {};
  return {
    ...(type === 'image' && resolveGalleryImage(ref) ? { image: ref } : {}),
    ...(type === 'video' ? { video: await (await import('../videoGen/history.js')).getHistoryItem(ref) } : {}),
    ...(type === 'track' ? { track: await (await import('../tracks/index.js')).getTrack(ref) } : {}),
    boards: (await Promise.all(boardIds.map((id) => getBoard(id)))).filter(Boolean),
  };
}

async function loadSketch(id) {
  const sketch = await readSketch(id);
  const text = sketch.output?.trim() ? sketch.output : (sketch.request?.premise ?? '');
  if (!SKETCH_SEEDABLE.includes(sketch.status) || (sketch.idea_id && !sketch.output?.trim())) {
    throw new ServerError('Only a finished sketch can be developed.', { status: 409, code: 'IDEA_DRAFT_NOT_READY' });
  }
  const loaded = { title: sketch.title, text, prompt: sketch.request?.prompt ?? text, sketch, ...(await sketchMedia(sketch)) };
  if (!sketch.idea_id) return { ...loaded, tags: [], threadRef: { kind: 'creative.sketch', id } };
  // The thread is about the idea, not one draft of it. A parent that is gone would thread a dead ref, so it is
  // a 404; the idea also supplies the tags the draft does not carry.
  const idea = await brainStorage.getById('ideas', sketch.idea_id);
  if (!idea) throw notFound();
  return { ...loaded, tags: cleanTags(idea.tags), threadRef: { kind: 'brain.idea', id: sketch.idea_id } };
}

// Resolve the source to its display title and the idea's text.
async function loadSource({ kind, id }) {
  // `brain.workbench-draft` is the name of a sketch source before #25740; drop it one release later.
  if (kind === 'creative.sketch' || kind === 'brain.workbench-draft') return loadSketch(id);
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

// Old "Develop as → Catalog idea" did not record structured commission provenance.
// A direct two-record thread, or a linked record with the exact original title and
// summary, is evidence of a previously filed idea, not authority to retag or edit it.
async function previouslyFiledCatalogIdea({ sketch, text, title }) {
  const source = { kind: 'creative.sketch', id: sketch.id };
  const threads = (await brainStorage.getThreadListRows()).filter(({ refs }) => Array.isArray(refs) && refs.some(ref => sameRef(ref, source)));
  const candidates = new Map();
  for (const thread of threads) {
    for (const ref of thread.refs.filter(ref => ref.kind === 'catalog.ingredient')) {
      const idea = await getIngredient(ref.id);
      if (idea?.type !== 'idea') continue;
      const direct = thread.refs.length === 2;
      if (!direct && ref.id !== `cat-idea-${sketch.id}` && !(idea.name === title && idea.payload?.summary === text)) continue;
      // Read the full, still-linked thread before returning it.
      const full = await brainStorage.getById('threads', thread.id);
      if (Array.isArray(full?.refs) && full.refs.some(other => sameRef(other, source)) && full.refs.some(other => sameRef(other, ref))) {
        candidates.set(idea.id, { idea, thread: full });
      }
    }
  }
  const saved = candidates.get(`cat-idea-${sketch.id}`);
  if (!saved && candidates.size > 1) {
    throw new ServerError('This sketch is already linked to multiple Catalog ideas. Open them under Developed as.', { status: 409, code: 'SKETCH_CATALOG_MULTIPLE' });
  }
  const existing = saved ?? candidates.values().next().value;
  if (!existing) return null;
  const { idea, thread } = existing;
  return {
    id: idea.id, label: idea.name, openPath: `/catalog/idea/${encodeURIComponent(idea.id)}`,
    reusedThread: thread,
    legacyCatalogLink: idea.payload?.commissionSketch?.sketchId !== sketch.id,
  };
}

const saveInOrder = createKeyCachedQueue();

export function developIdea(input) {
  // Serialize creation plus its thread and sketch disposition for simultaneous saves.
  if (input.target === 'catalog-idea' && ['creative.sketch', 'brain.workbench-draft'].includes(input.source.kind) && !input.targetId) {
    return saveInOrder(input.source.id, () => developIdeaOnce(input));
  }
  return developIdeaOnce(input);
}

async function developIdeaOnce({ source, target, targetId }) {
  const loaded = await loadSource(source);
  const { refKind: targetKind, nextAction: firstAction } = DEVELOP_TARGETS[target];
  const commissionSave = !targetId && target === 'catalog-idea' && loaded.sketch?.source === 'commission';
  const previous = commissionSave ? await previouslyFiledCatalogIdea(loaded) : null;
  const created = targetId ? await resolveExistingTarget(target, targetId) : previous ?? await createDevelopTarget(target, loaded);
  const nextAction = created.nextAction ?? firstAction;
  // Record the development on the Catalog idea so its usage and "Used in" reflect it.
  if (loaded.ingredient && isDevelopedRef({ kind: targetKind })) {
    await linkIngredientToRef(loaded.ingredient.id, targetKind, created.id, catalogReferenceRole(loaded.ingredient.type, targetKind));
  }
  const { kind: refKind, id: refId } = loaded.threadRef ?? source;
  const sourceRef = { kind: refKind, id: refId, label: clip(loaded.title, 200) || refId };
  const targetRef = { kind: targetKind, id: created.id, label: clip(created.label, 200) || created.id };

  const { thread, created: threadCreated } = created.reusedThread
    ? { thread: created.reusedThread, created: false }
    : await linkThroughThread({
      sourceRef,
      targetRef,
      title: clip(loaded.title, 200) || refId,
      tags: loaded.tags,
      nextAction,
    });
  if (loaded.sketch?.status === 'ready') {
    try {
      await decideSketch(source.id, { action: 'keep' });
    } catch (err) {
      // The Catalog copy and its link are already saved. A concurrent explicit
      // disposition should win over this incidental keep, not fail the save.
      if (!commissionSave || err.code !== 'SKETCH_STATE' || !['ready', 'kept', 'parked'].includes((await readSketch(source.id)).status)) throw err;
    }
  }
  console.log(`🧵 Developed ${source.kind} as ${target}; ${threadCreated ? 'created thread' : 'added ref to thread'} ${thread.id}`);
  return { thread, created: threadCreated, truncated: created.truncated ?? null, target: { ...targetRef, openPath: created.openPath },
    ...(created.legacyCatalogLink ? { legacyCatalogLink: true } : {}) };
}

/** Unlink a Brain idea, Catalog idea or sketch (`source`) from the project `ref: { kind, id }`; resolves `{ unlinked }`. */
export async function undevelopIdea({ source, ref }) {
  if (source.kind === 'catalog.ingredient') await unlinkIngredientFromRef(source.id, ref.kind, ref.id, catalogReferenceRole('idea', ref.kind));
  return { unlinked: await unlinkFromThreads({ sourceRef: source, targetRef: ref }) };
}
