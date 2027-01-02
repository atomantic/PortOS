/**
 * Render a mood board text note into an image (#10531).
 *
 * A board built from words alone (the autonomous Music Video brief writes one)
 * shows nothing visual. This queues an image job for a text note — the note's
 * words plus the board's composed style — and the completion hook
 * (moodBoardItemRenderHook.js) turns the note into an image item in place.
 *
 * The backend is the caller's pin when given, else the render target's saved
 * default, else the install's default image backend. Only queueable backends
 * (local + the cloud lanes) apply: the completion hook rides the media queue.
 */

import { basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { promptAddition } from '../../lib/modelInput.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import { queueableImageParams } from '../imageGen/queueableParams.js';
import * as store from './db.js';
import { noteRenderFailureReason } from './logic.js';

export const MOOD_BOARD_RENDER_TAG = 'moodBoardRender';
const RENDER_SIZE = Object.freeze({ width: 1024, height: 1024 });

// Overridable for tests (queue, settings and socket are process singletons).
const deps = {
  getSettings: async () => (await import('../settings.js')).getSettings(),
  enqueue: async (job) => (await import('../mediaJobQueue/index.js')).enqueueJob(job),
  isJobLive: async (jobId) => (await import('../mediaJobQueue/index.js')).isMediaJobLive(jobId),
  imageParams: async (settings, route, common) => (await queueableImageParams(settings, route, common, {
    what: 'board notes', code: 'MOOD_BOARD_RENDER_UNAVAILABLE',
  })).params,
  emit: (payload) => import('../socketIo.js')
    .then(({ emitToOperators }) => emitToOperators('mood-board:item-render', payload))
    .catch((err) => console.error(`❌ mood-board item-render emit failed: ${err.message}`)),
};
export const __setDepsForTests = (overrides) => Object.assign(deps, overrides);

/**
 * The image prompt for a note: its words, then the board's composed look, sent
 * whole, with each block PortOS adds listed as a labeled addition (#11317).
 */
function buildItemRenderPrompt(board, item) {
  const text = String(item?.text || '').trim();
  const style = isNonBlankStr(board?.style?.prompt) ? board.style.prompt.trim() : '';
  const subject = `Mood board reference image: ${text}`;
  const styleBlock = style && `Visual style (aesthetic only; keep the subject above, do not copy any subject or scene described here): ${style}`;
  return {
    prompt: style ? `${subject}\n\n${styleBlock}` : subject,
    promptAdditions: [
      promptAddition('mood-board-note', 'Mood board reference', 'Mood board reference image: [note]'),
      promptAddition('board-style', 'Board style', styleBlock),
    ].filter(Boolean),
  };
}

// Also used before prompt writing, so a disabled renderer never spends an LLM run.
export async function prepareBoardRenderParams(route, common = {}) {
  return deps.imageParams(await deps.getSettings(), route, common);
}

function announce(boardId, itemId, status, error = null) {
  emitRecordUpdated('moodBoard', boardId);
  deps.emit({ boardId, itemId, status, ...(error ? { error } : {}) });
}

/**
 * Queue a render for one text note. Resolves to `{ item, jobId }` with the
 * note's current render state. Throws NOT_FOUND / MOOD_BOARD_ITEM_NOT_TEXT /
 * MOOD_BOARD_RENDER_BUSY / MOOD_BOARD_RENDER_UNAVAILABLE.
 *
 * @param {string} boardId
 * @param {string} itemId
 * @param {{ mode?: string, model?: string, target?: string }} [route]
 */
export async function renderBoardItem(boardId, itemId, route = {}) {
  const board = await store.getBoard(boardId);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  const previous = board.items?.find((it) => it?.id === itemId)?.render;
  route = { ...previous?.options, ...route };
  const priorJobId = previous?.jobId;
  const priorLive = priorJobId ? await deps.isJobLive(priorJobId) : false;
  // A job id this request never saw (a concurrent render settled it after the
  // read above) counts as live, so the lock can't let a duplicate through.
  const claimed = await store.claimBoardItemRender(boardId, itemId, {
    isLive: (jobId) => jobId !== priorJobId || priorLive,
    options: route,
  });

  const { queuedAt } = claimed.render;
  const { prompt, promptAdditions } = buildItemRenderPrompt(board, claimed);
  const negativePrompt = isNonBlankStr(board.style?.negativePrompt) ? board.style.negativePrompt.trim() : undefined;
  let jobId;
  try {
    const params = await prepareBoardRenderParams(route, {
      prompt,
      promptAdditions: [...promptAdditions, promptAddition('board-negative', 'Board avoid (negative prompt)', negativePrompt)].filter(Boolean),
      ...(negativePrompt ? { negativePrompt } : {}),
      width: route.width ?? RENDER_SIZE.width,
      height: route.height ?? RENDER_SIZE.height,
      [MOOD_BOARD_RENDER_TAG]: { boardId, itemId },
    });
    ({ jobId } = await deps.enqueue({ kind: 'image', params, owner: `mood-board-render:${boardId}` }));
    if (!jobId) throw new Error('The image job was not queued');
  } catch (err) {
    // A refused render never strands the note in "rendering".
    const { changed } = await store.settleBoardItemRender(boardId, itemId, {
      jobId: null, status: 'failed', error: noteRenderFailureReason('failed', err.message), queuedAt,
    });
    if (changed) announce(boardId, itemId, 'failed', err.message);
    throw err;
  }
  const { item, changed } = await store.settleBoardItemRender(boardId, itemId, { jobId, status: 'queued', queuedAt });
  if (changed) announce(boardId, itemId, 'queued');
  console.log(`🖼️ Mood board ${boardId.slice(0, 11)} note ${itemId.slice(0, 12)} → image job ${String(jobId).slice(0, 8)}`);
  return { item, jobId };
}

/** Completion: turn the note into the rendered image. Null when the job was stale. */
export async function attachRenderedItem({ boardId, itemId, jobId, retryOf, filename, prompt }) {
  const item = await store.applyBoardItemRender(boardId, itemId, { jobId, retryOf, filename, prompt });
  if (item) {
    announce(boardId, itemId, 'done');
    await fileIntoBoardCollection(boardId, filename);
  }
  return item;
}

// Best-effort: a collection problem never fails the render attach.
async function fileIntoBoardCollection(boardId, filename) {
  if (typeof filename !== 'string' || !filename) return;
  try {
    const { findOrCreateMoodBoardCollection, bulkUpdateCollectionItems } = await import('../mediaCollections.js');
    const board = await store.getBoard(boardId);
    const collection = await findOrCreateMoodBoardCollection({ boardId, boardName: board?.name });
    await bulkUpdateCollectionItems(collection.id, { add: [{ kind: 'image', ref: basename(filename) }] });
  } catch (err) {
    console.error(`❌ Mood board ${boardId} collection filing failed: ${err?.message || err}`);
  }
}

/** A failed or canceled job puts the note back to text with the reason. */
export async function failRenderedItem({ boardId, itemId, jobId, retryOf }, status, error) {
  const reason = noteRenderFailureReason(status, error);
  const { item, changed } = await store.settleBoardItemRender(boardId, itemId, { jobId, retryOf, status: 'failed', error: reason });
  if (changed) announce(boardId, itemId, 'failed', reason);
  return changed ? item : null;
}
