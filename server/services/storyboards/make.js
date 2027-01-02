/**
 * Storyboard panel maker — runs a board's recipe nodes for one panel.
 *
 * An LLM node (prompt writer / enhancer) runs inline: its input prompt and the
 * system prompt wired into it are sent as one visible text, and the answer
 * lands on the panel as that node's editable output. An image node queues one
 * media job per frame; storyboardPanelImageHook.js turns each finished frame
 * into a panel take (selection is never changed by a new take). Runs happen
 * only on the user's tap — nothing here is called at boot or in the background.
 *
 * Run state lives on the panel (`panel.make.nodes[nodeId]`) and is written
 * through `mutateStoryboard`, so a run racing a panel edit merges against the
 * freshest record. A run id guards each LLM result and each frame's
 * bookkeeping, so a slow earlier run can't overwrite a newer one.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { copyFileGuarded, ensureDir, PATHS, resolveImageInputPath } from '../../lib/fileUtils.js';
import { referenceCapacity } from '../../lib/image/referenceCapacity.js';
import { fitLocalImageSize } from '../../lib/localImageInputRules.js';
import { promptAddition } from '../../lib/modelInput.js';
import { greyboxCameraImage } from '../../lib/musicVideo/musicVideoGreybox.js';
import { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } from '../../lib/creative/creativeLatitude.js';
import {
  effectiveRecipe, imageNodePrompt, nodeInputValue, panelNodeState, RECIPE_LIMITS, recipeRunOrder, sanitizeRecipe, STORYBOARD_RENDER_SIZES,
  settledImageFrameCount, upstreamNode,
} from '../../lib/storyboard/storyboardRecipe.js';
import { newStoryboardEntityId, STORYBOARD_LIMITS } from '../../lib/storyboard/storyboardVocabulary.js';
import { getStoryboard, mutateStoryboard } from './index.js';
import { listRaw } from './store.js';

export const STORYBOARD_PANEL_RENDER_TAG = 'storyboardPanelRender';

// Overridable for tests (provider runner, queue, settings and socket are process singletons).
const deps = {
  resolveProvider: async (args) => (await import('../promptRunner.js')).resolveProviderAndModel(args),
  runPrompt: async (args) => (await import('../promptRunner.js')).runPromptThroughProvider(args),
  getSettings: async () => (await import('../settings.js')).getSettings(),
  jobStatus: async (jobId) => (await import('../mediaJobQueue/index.js')).getJob(jobId)?.status ?? null,
  enqueue: async (job) => (await import('../mediaJobQueue/index.js')).enqueueJob(job),
  markupPath: async (key) => (await import('../mediaSketches.js')).getSketchPngPath(key),
  linkedMedia: async (ids) => (await import('../catalogDB/media.js')).listMediaForIngredients(ids),
  ingredient: async (id) => (await import('../catalogDB/ingredients.js')).getIngredient(id),
  resolveImage: (image) => resolveImageInputPath(image),
  emit: (payload) => import('../socketIo.js')
    .then(({ emitToOperators }) => emitToOperators('storyboard:make', payload))
    .catch((err) => console.error(`❌ storyboard:make emit failed: ${err.message}`)),
  emitBatch: (payload) => import('../socketIo.js')
    .then(({ emitToOperators }) => emitToOperators('storyboard:make-batch', payload))
    .catch((err) => console.error(`❌ storyboard:make-batch emit failed: ${err.message}`)),
};
export const __setDepsForTests = (overrides) => Object.assign(deps, overrides);

const notFound = (what) => new ServerError(`${what} not found`, { status: 404, code: 'NOT_FOUND' });
const refuse = (message, code = 'STORYBOARD_MAKE_REFUSED', status = 400) => new ServerError(message, { status, code });

function locate(board, panelId) {
  for (const beat of board.beats) {
    const panel = beat.panels.find((p) => p.id === panelId);
    if (panel) return { beat, panel };
  }
  throw notFound('Panel');
}

function recipeNode(board, nodeId) {
  const recipe = effectiveRecipe(board);
  const node = recipe.nodes.find((n) => n.id === nodeId);
  if (!node) throw notFound('Recipe node');
  return { recipe, node };
}

/** Write one node's state on a panel; `patch` may be a function of the current state. */
function patchNodeState(draft, panelId, nodeId, patch) {
  const { panel } = locate(draft, panelId);
  const current = panelNodeState(panel, nodeId);
  const next = typeof patch === 'function' ? patch(current, panel) : { ...current, ...patch };
  if (!next) return false;
  panel.make = { nodes: { ...(panel.make?.nodes || {}), [nodeId]: next } };
  return true;
}

function announce(storyboardId, panelId, nodeId, status, error = '') {
  deps.emit({ storyboardId, panelId, nodeId, status, ...(error ? { error } : {}) });
}

const LINKED_IMAGE = /\.(png|jpe?g|webp)$/i;
const isLinkedImage = (row) => !!row
  && (row.kind === 'portrait' || row.kind === 'reference')
  && LINKED_IMAGE.test(row.mediaKey || '');

/**
 * The panel's linked catalog cast, environments and objects as reference
 * images. A `linkMedia` pick names one gallery image of that record; anything
 * else (no pick, a missing file, a non-image) keeps the newest portrait, else
 * the newest reference. A catalog that can't be read yields none (the run
 * still has its own refs).
 *
 * The place `panel.setShot` names sends that saved camera's picture instead,
 * over any pick. When the camera has none, `setCameraFallback` says what goes
 * in its place: the `'general'` set picture, or `'none'`. It stays null when
 * the catalog could not be read, which says nothing about the camera.
 */
async function resolveLinkedRefs(panel) {
  // Places and objects lead: a backend cap keeps the first refs, and the set is
  // the one reference no other link can stand in for (#14381).
  const ids = [...panel.environmentIds, ...panel.objectIds, ...panel.castIds];
  let setCameraFallback = null;
  if (!ids.length) return { linkedRefs: [], setCameraFallback };
  const media = await deps.linkedMedia(ids).catch((err) => {
    console.warn(`⚠️ Storyboard references unavailable: ${err.message}`);
    return new Map();
  });
  const picks = panel.linkMedia && typeof panel.linkMedia === 'object' && !Array.isArray(panel.linkMedia) ? panel.linkMedia : {};
  const refs = await Promise.all(ids.map(async (id) => {
    const rows = media.get(id) || [];
    const wanted = typeof picks[id] === 'string' ? picks[id] : '';
    const row = (wanted && rows.find((item) => item.mediaKey === wanted && isLinkedImage(item))) || rows.find(isLinkedImage);
    const shotId = panel.setShot?.environmentId === id && media.has(id) ? panel.setShot.shotId : null;
    if (!row && !shotId) return null;
    const record = await deps.ingredient(id).catch(() => null);
    const label = record?.name || '';
    if (shotId && record) {
      const { shot, capture } = greyboxCameraImage(record, rows, shotId);
      if (capture) return { refId: id, image: capture.mediaKey, label: `${label} · ${shot.label}` };
      setCameraFallback = row ? 'general' : 'none';
    }
    return row ? { refId: id, image: row.mediaKey, label } : null;
  }));
  return { linkedRefs: refs.filter(Boolean), setCameraFallback };
}

/** What the drawer shows beside the board record: the panel's linked reference images and set camera fallback. */
export async function getPanelMake(storyboardId, panelId) {
  const board = await getStoryboard(storyboardId);
  const { panel } = locate(board, panelId);
  return resolveLinkedRefs(panel);
}

/** Replace a board's recipe; null restores the default for its art style. */
export async function updateRecipe(storyboardId, recipe) {
  const { board } = await mutateStoryboard(storyboardId, (draft) => {
    draft.recipe = recipe === null ? null : sanitizeRecipe(recipe);
  });
  return board;
}

const NODE_STATE_FIELDS = ['text', 'excludedRefs', 'extraRefs'];

/** Edit a node's per-panel values: an LLM output, removed or added references. */
export async function updatePanelNode(storyboardId, panelId, nodeId, patch) {
  const fields = Object.fromEntries(NODE_STATE_FIELDS.filter((k) => Object.hasOwn(patch, k)).map((k) => [k, patch[k]]));
  const { board } = await mutateStoryboard(storyboardId, (draft) => {
    recipeNode(draft, nodeId);
    patchNodeState(draft, panelId, nodeId, fields);
  });
  return board;
}

/** Run a node for one panel. Resolves to the board with the node's new state. */
export async function runPanelNode(storyboardId, panelId, nodeId, { batch } = {}) {
  const board = await getStoryboard(storyboardId);
  if (batch?.status === 'canceling') return board;
  const { node } = recipeNode(board, nodeId);
  if (node.type === 'llm') return runLlmNode(board, panelId, node, { batch });
  if (node.type === 'image') return runImageNode(board, panelId, node, { batch });
  throw refuse(`A ${node.title} node has nothing to run; it passes its value along.`);
}

function inputContext(board, panelId, linkedRefs = []) {
  const { beat, panel } = locate(board, panelId);
  return { beat, panel, linkedRefs };
}

// A correction asks the writer to redo its own prompt with the director's
// note; the note is quoted as written and the whole block is a listed addition.
function correctionText({ current, note }) {
  return [
    ...(current ? ['The current frame was drawn from this prompt:', current, ''] : []),
    `The director marked up the current frame and asks for this change: "${note}"`,
    'Rewrite the prompt with that change. Keep everything the note does not mention, and say plainly where things now sit in the frame.',
  ].join('\n');
}

async function runLlmNode(board, panelId, node, { correction = null, batch } = {}) {
  const recipe = effectiveRecipe(board);
  const context = inputContext(board, panelId);
  const prompt = nodeInputValue(recipe, node.id, 'prompt', context).trim();
  if (!prompt) throw refuse(`${node.title} has no prompt: write the shot in the panel, or wire a text node into its Prompt.`);
  const system = nodeInputValue(recipe, node.id, 'system', context).trim();
  const systemNode = upstreamNode(recipe, node.id, 'system');
  const correcting = correction ? correctionText(correction) : '';

  // A batch canceled mid-resolve stops quietly, even when the resolver refused the provider.
  const resolved = await deps.resolveProvider({ providerId: node.settings.providerId || null, model: node.settings.model || null })
    .catch((err) => { if (batch?.status === 'canceling') return null; throw err; });
  if (batch?.status === 'canceling') return board;
  const { provider, selectedModel } = resolved;
  if (!provider) throw refuse('No AI provider is set up; pick one in the node settings.', 'NO_PROVIDER', 503);

  // The system prompt leads the one text the model reads; both blocks are
  // listed beside the user's words so Show full prompt names each.
  const userText = correcting ? `${prompt}\n\n${correcting}` : prompt;
  const sentPrompt = withCreativeLatitude(system ? `${system}\n\n---\n\n${userText}` : userText);
  const promptAdditions = [
    CREATIVE_LATITUDE_ADDITION,
    system ? promptAddition('system-prompt', `System prompt (${systemNode?.title || 'node'})`, system) : null,
    correcting ? promptAddition('correction', 'Correction', correcting) : null,
  ].filter(Boolean);
  const runId = randomUUID();
  await mutateStoryboard(board.id, (draft) => patchNodeState(draft, panelId, node.id, {
    status: 'running', error: '', runId, sentPrompt, promptAdditions, providerId: provider.id, model: selectedModel || '',
  }));
  announce(board.id, panelId, node.id, 'running');

  let text = '';
  let error = '';
  try {
    const result = await deps.runPrompt({
      provider, model: selectedModel, effort: node.settings.effort || undefined, prompt: sentPrompt, source: 'storyboard-panel-prompt',
    });
    text = String(result?.text || '').trim();
    if (!text) error = 'The model answered with nothing.';
  } catch (err) {
    error = err?.message || 'The prompt run failed';
  }
  const { board: next } = await mutateStoryboard(board.id, (draft) => patchNodeState(draft, panelId, node.id, (current) => (
    current.runId === runId
      ? { ...current, status: error ? 'failed' : 'done', error: error.slice(0, RECIPE_LIMITS.error), ...(error ? {} : { text: text.slice(0, RECIPE_LIMITS.text) }), runAt: new Date().toISOString() }
      : null
  )));
  announce(board.id, panelId, node.id, error ? 'failed' : 'done', error);
  if (error) console.log(`🚫 Storyboard ${board.id.slice(0, 11)} node ${node.id} run failed: ${error}`);
  return next;
}

/**
 * The backend and model an image node renders on, and how many pictures one
 * frame sends there (`capacity`): the model's own limit, within PortOS's.
 */
async function resolveImageTarget(node, needsInputImages) {
  const [settings, { resolveQueueableImage }, { selectLocalImageModelFromSettings }] = await Promise.all([
    deps.getSettings(), import('../imageGen/queueableParams.js'), import('../imageGen/prepareParams.js'),
  ]);
  const { imageMode: mode, imageModelId: model } = node.settings;
  const target = await resolveQueueableImage(settings, {
    mode, model, needsInputImages, localModelId: model || undefined,
    pickLocalModel: (inherited) => selectLocalImageModelFromSettings(settings, model || undefined, undefined, inherited),
  }, { what: 'storyboard panels', code: 'STORYBOARD_RENDER_UNAVAILABLE' });
  const limit = referenceCapacity({ mode: target.mode, local: target.localModel, cloud: target.cloud });
  return { ...target, capacity: Math.min(limit, RECIPE_LIMITS.images) };
}

// The leading references that fit, and the rest with the reason each stays
// behind. A reference whose file is gone takes no slot.
function splitReferences(refs, pathOf, capacity) {
  const sent = [];
  const skipped = [];
  for (const ref of refs) {
    const path = pathOf(ref);
    const shown = { image: ref.image, label: ref.label };
    if (!path) skipped.push({ ...shown, reason: 'missing' });
    else if (sent.length >= capacity) skipped.push({ ...shown, reason: 'limit' });
    else sent.push({ ...shown, path });
  }
  return { sent, skipped };
}

/**
 * What an image node sends for one panel, with nothing queued or saved: the
 * job's params, the references in them and the ones left out, and `record`,
 * the exact text the chosen backend's own prompt builder makes of those
 * params. A run queues this and the Prompts tab previews it, so both read one
 * preparation. The model reads the shot (the node's Prompt input) as written,
 * then a correction note when there is one, then the style (its Style input).
 */
async function prepareImageRun(board, panelId, node, { frameRef = null, note = '', target: chosen = null } = {}) {
  const recipe = effectiveRecipe(board);
  const { panel } = locate(board, panelId);
  const context = inputContext(board, panelId, (await resolveLinkedRefs(panel)).linkedRefs);
  const { shot, prompt, additions: promptAdditions } = imageNodePrompt(recipe, node.id, context, { note });
  if (!shot) throw refuse(`${node.title} has no prompt: write the shot in the panel, or wire a text node into its Prompt.`);
  if (prompt.length > RECIPE_LIMITS.imagePrompt) {
    throw refuse(`The prompt is ${prompt.length.toLocaleString()} characters; image models take at most ${RECIPE_LIMITS.imagePrompt.toLocaleString()}. Shorten it in the node it comes from.`, 'PROMPT_TOO_LONG');
  }
  const wired = nodeInputValue(recipe, node.id, 'images', context);
  const refs = frameRef ? [frameRef, ...wired.filter((ref) => ref.image !== frameRef.image)] : wired;
  const pathOf = (ref) => ref.path || deps.resolveImage(ref.image);
  const target = chosen || await resolveImageTarget(node, refs.some(pathOf));
  const { sent, skipped } = splitReferences(refs, pathOf, target.capacity);
  const [{ imageJob }, { previewPreparedImagePrompt }] = await Promise.all([
    import('../imageGen/queueableParams.js'), import('../imageGen/promptPreview.js'),
  ]);
  const frame = STORYBOARD_RENDER_SIZES[board.aspectRatio];
  const { mode, params } = await imageJob(target, {
    prompt,
    promptAdditions,
    ...(target.localModel ? fitLocalImageSize(target.localModel, frame) : frame),
    ...(sent.length ? { referenceImagePaths: sent.map((ref) => ref.path), referenceImageStrengths: sent.map(() => 1) } : {}),
  });
  const record = await previewPreparedImagePrompt({ params, mode, settings: target.settings });
  return { params, record, sentRefs: sent.map(({ image, label }) => ({ image, label })), skippedRefs: skipped };
}

/** What an image node's next run would send for one panel: nothing is queued, saved or spent. */
export async function previewPanelNode(storyboardId, panelId, nodeId) {
  const board = await getStoryboard(storyboardId);
  const { node } = recipeNode(board, nodeId);
  if (node.type !== 'image') throw refuse(`A ${node.title} node makes no picture, so there is no image prompt to preview.`);
  const { record, sentRefs, skippedRefs } = await prepareImageRun(board, panelId, node);
  return { promptAdditions: [], ...record, sentRefs, skippedRefs };
}

/** Queue an image node's frames, and record on the panel exactly what they were sent. */
async function runImageNode(board, panelId, node, { frameRef = null, count: frames = null, selectOnLand = false, note = '', target = null, batch } = {}) {
  const { panel } = locate(board, panelId);
  const count = frames || node.settings.count;
  if (panel.takes.length + count > STORYBOARD_LIMITS.takes) {
    throw refuse(`This panel keeps at most ${STORYBOARD_LIMITS.takes} takes and has ${panel.takes.length}; remove some before making ${count} more.`, 'STORYBOARD_LIMIT', 409);
  }
  const { params: prepared, record, sentRefs, skippedRefs } = await prepareImageRun(board, panelId, node, { frameRef, note, target });
  if (batch?.status === 'canceling') return board;
  const runId = randomUUID();
  const params = { ...prepared, [STORYBOARD_PANEL_RENDER_TAG]: { storyboardId: board.id, panelId, nodeId: node.id, runId } };
  // The run id lands before any job is queued, so a frame that finishes or
  // fails at once is already counted against this run.
  await mutateStoryboard(board.id, (draft) => patchNodeState(draft, panelId, node.id, {
    status: 'queued', error: '', runId, frameCount: count, jobIds: [], completedJobIds: [], failedJobIds: [], takeIds: [], sentPrompt: record.sentPrompt,
    sentRefs, skippedRefs, promptAdditions: record.promptAdditions || [], providerId: node.settings.imageMode || '', model: node.settings.imageModelId || '',
    selectOnLand, runAt: new Date().toISOString(),
  }));
  const jobIds = [];
  let enqueueError = null;
  for (let i = 0; i < count && !enqueueError; i += 1) {
    // The first frame belongs to the run we just persisted. Stop queuing the
    // remaining frames at the next boundary and settle against the actual count.
    if (i > 0 && batch?.status === 'canceling') break;
    const queued = await deps.enqueue({ kind: 'image', params, owner: `storyboard:${board.id}` }).catch((err) => { enqueueError = err; return null; });
    if (queued?.jobId) jobIds.push(queued.jobId);
  }
  if (enqueueError) console.log(`🚫 Storyboard ${board.id.slice(0, 11)} queued ${jobIds.length} of ${count} frames: ${enqueueError.message}`);
  const { board: next } = await mutateStoryboard(board.id, (draft) => patchNodeState(draft, panelId, node.id, (current) => {
    if (current.runId !== runId) return null;
    const recorded = { ...current, jobIds, frameCount: jobIds.length, ...(enqueueError ? { error: String(enqueueError.message).slice(0, RECIPE_LIMITS.error) } : {}) };
    return { ...recorded, status: settledStatus(recorded) };
  }));
  if (!jobIds.length) {
    announce(board.id, panelId, node.id, 'failed', enqueueError?.message || 'No frame was queued');
    throw enqueueError || refuse('No frame was queued.');
  }
  announce(board.id, panelId, node.id, 'queued');
  console.log(`🖼️ Storyboard ${board.id.slice(0, 11)} panel ${panelId.slice(0, 12)} → ${jobIds.length} image job(s)`);
  return next;
}

/**
 * The frame a correction starts from: the take's saved markup (the image with
 * the strokes drawn on it), else the take as it is. The markup is copied into
 * the image-refs root as a staged `ref-<uuid>` input, so a later re-draw can't
 * change what this run sent and the refs GC keeps it while a render names it.
 */
async function correctionFrame(image) {
  const markup = await deps.markupPath(`image:${image}`);
  if (!markup) {
    if (!deps.resolveImage(image)) throw refuse('This frame\'s picture is no longer in the gallery, so it cannot be redrawn.');
    return { image, label: 'Current frame' };
  }
  await ensureDir(PATHS.imageRefs);
  const staged = `ref-${randomUUID()}.png`;
  const path = join(PATHS.imageRefs, staged);
  await copyFileGuarded(markup, path);
  return { image: staged, label: 'Marked-up frame', path };
}

/**
 * Correct a panel's frame: the Image node makes new frames with the
 * marked-up frame as the first reference and the note after the shot; with a
 * prompt writer wired in, the writer rewrites its prompt with the note instead. New frames land as takes; the
 * selection is unchanged. Resolves to the board once the frames are queued; a
 * writer failure is refused (its node card keeps the reason). An image model
 * that takes no picture is refused before the writer runs: it would draw a
 * different frame without ever seeing this one.
 */
export async function correctPanel(storyboardId, panelId, { takeId, note }) {
  const board = await getStoryboard(storyboardId);
  const recipe = effectiveRecipe(board);
  const { panel } = locate(board, panelId);
  const take = panel.takes.find((t) => t.id === takeId);
  if (!take) throw notFound('Take');
  if (!take.image) throw refuse('Only a frame image can be corrected; this take is a sketch you can draw on directly.');
  const imageNode = recipeRunOrder(recipe).find((n) => n.type === 'image');
  if (!imageNode) throw refuse('The recipe has no Image node, so there is nothing to redraw.');
  const target = await resolveImageTarget(imageNode, true);
  if (!target.capacity) {
    throw refuse('This image model takes no input picture, so it cannot redraw a frame. Choose another model on the Prompts tab.', 'STORYBOARD_MODEL_TAKES_NO_PICTURE');
  }
  const writer = upstreamNode(recipe, imageNode.id, 'prompt');
  const frameRef = await correctionFrame(take.image);
  if (writer?.type !== 'llm') {
    const next = await runImageNode(board, panelId, imageNode, { frameRef, note, target });
    console.log(`✏️ Storyboard ${storyboardId.slice(0, 11)} panel ${panelId.slice(0, 12)} corrected from ${frameRef.label.toLowerCase()}`);
    return next;
  }
  const current = panelNodeState(panel, writer.id).text.trim();
  const written = await runLlmNode(board, panelId, writer, { correction: { current, note } });
  const writerState = panelNodeState(locate(written, panelId).panel, writer.id);
  if (writerState.status === 'failed') throw refuse(`${writer.title} could not rewrite the prompt: ${writerState.error}`, 'STORYBOARD_CORRECTION_FAILED', 502);
  const next = await runImageNode(written, panelId, imageNode, { frameRef, target });
  console.log(`✏️ Storyboard ${storyboardId.slice(0, 11)} panel ${panelId.slice(0, 12)} corrected from ${frameRef.label.toLowerCase()}`);
  return next;
}

const settledStatus = (state) => (settledImageFrameCount(state) >= state.frameCount
  ? (state.takeIds.length ? 'done' : 'failed')
  : 'queued');

const hasSettledJob = (state, jobId) => state.completedJobIds.includes(jobId) || state.failedJobIds.includes(jobId);

// A retried frame takes the place of the failed job it replaced; the error goes with the last failure.
function dropReplacedFailures(state, retryOf) {
  const failedJobIds = state.failedJobIds.filter((id) => !retryOf?.includes(id));
  if (failedJobIds.length === state.failedJobIds.length) return state;
  return { ...state, failedJobIds, ...(failedJobIds.length ? {} : { error: '' }) };
}

/** Completion: the frame becomes a panel take. Null if it cannot add a take or has already settled. */
export async function attachPanelFrame({ storyboardId, panelId, nodeId, runId, jobId, filename, job }) {
  const retryOf = job?.params?.retryOf;
  let takeId = null;
  const { board, result } = await mutateStoryboard(storyboardId, (draft) => {
    const { panel } = locate(draft, panelId);
    const state = panelNodeState(panel, nodeId);
    if (state.runId === runId && hasSettledJob(state, jobId)) return false;
    // A full panel (a manual take or another run filled it meanwhile) drops
    // the frame, counted as failed so the node still settles.
    if (panel.takes.length >= STORYBOARD_LIMITS.takes) {
      patchNodeState(draft, panelId, nodeId, (current) => countFailed(current, runId, jobId, `The panel is full (${STORYBOARD_LIMITS.takes} takes); a frame was dropped`, retryOf));
      return;
    }
    takeId = newStoryboardEntityId('take');
    panel.takes.push({ id: takeId, source: 'generated', image: filename, addedAt: new Date().toISOString() });
    patchNodeState(draft, panelId, nodeId, (current) => {
      if (current.runId !== runId) return null;
      // A redraw-all run asked for its first frame to become the panel's art.
      if (current.selectOnLand && !current.takeIds.length) panel.selectedTakeId = takeId;
      const next = { ...dropReplacedFailures(current, retryOf), completedJobIds: [...current.completedJobIds, jobId], takeIds: [...current.takeIds, takeId] };
      return { ...next, status: settledStatus(next) };
    });
  }).catch((err) => {
    if (err?.code === 'NOT_FOUND') return { board: null };
    throw err;
  });
  if (!board || result === false) return null;
  announce(storyboardId, panelId, nodeId, takeId ? 'frame' : 'failed');
  return takeId ? { takeId } : null;
}

function countFailed(current, runId, jobId, reason, retryOf) {
  if (current.runId !== runId || hasSettledJob(current, jobId)) return null;
  const kept = dropReplacedFailures(current, retryOf);
  const next = { ...kept, failedJobIds: [...kept.failedJobIds, jobId], error: String(reason).slice(0, RECIPE_LIMITS.error) };
  return { ...next, status: settledStatus(next) };
}

/** A failed or canceled frame is counted, and the node settles when its last frame does. */
export async function failPanelFrame({ storyboardId, panelId, nodeId, runId, jobId, job }, status, error) {
  const reason = status === 'canceled' ? 'A frame was canceled' : (error || 'A frame failed');
  const outcome = await mutateStoryboard(storyboardId, (draft) => patchNodeState(draft, panelId, nodeId, (current) => countFailed(current, runId, jobId, reason, job?.params?.retryOf)))
    .catch((err) => {
      if (err?.code !== 'NOT_FOUND') throw err;
    });
  if (outcome?.result) announce(storyboardId, panelId, nodeId, 'failed', reason);
}

// Make empty panels: one batch per board at a time, in memory only (a restart
// ends it; nothing resumes on its own at boot).
const batches = new Map();
const RUNNABLE_TYPES = new Set(['llm', 'image']);
const IN_FLIGHT = new Set(['running', 'queued']);
// An LLM call dies with the process; a queued image run whose jobs the queue no longer knows can never settle.
export const STORYBOARD_RESTART_ERROR = 'Interrupted by server restart — retry to run again';
export const STORYBOARD_MISSING_JOB_ERROR = 'Frame render jobs no longer exist — retry to run again';

/**
 * Boot recovery: an LLM call dies with the process and a queued image run whose
 * media jobs the queue no longer knows (pruned from the archive) can never
 * settle, so either would stay in IN_FLIGHT and lock its panel out of "Make
 * empty panels" / "Redraw all". Image runs whose jobs the queue still holds,
 * live or restart-failed, are left to the completion hooks (the restart-failed
 * ones are delivered to `failPanelFrame`). State repair only: nothing here
 * calls a provider or enqueues a job.
 */
export async function recoverInterruptedStoryboardNodes() {
  let recovered = 0;
  const rows = await listRaw();
  for (const raw of rows) {
    if (raw?.deleted || !raw.id) continue;
    const inFlight = (raw.beats || []).some((beat) => (beat.panels || []).some((panel) => (
      Object.values(panel.make?.nodes || {}).some((state) => IN_FLIGHT.has(state?.status)))));
    if (!inFlight) continue;
    // Resolve what the queue still knows before the write so the mutator stays synchronous.
    const held = new Set();
    for (const beat of raw.beats) {
      for (const panel of beat.panels || []) {
        for (const state of Object.values(panel.make?.nodes || {})) {
          if (state?.status !== 'queued') continue;
          for (const jobId of state.jobIds || []) {
            if (await deps.jobStatus(jobId)) held.add(`${panel.id}/${state.runId}`);
          }
        }
      }
    }
    await mutateStoryboard(raw.id, (draft) => {
      for (const beat of draft.beats) {
        for (const panel of beat.panels) {
          for (const [nodeId, state] of Object.entries(panel.make?.nodes || {})) {
            if (!IN_FLIGHT.has(state.status)) continue;
            if (state.status === 'queued' && held.has(`${panel.id}/${state.runId}`)) continue;
            panel.make.nodes[nodeId] = { ...state, status: 'failed', error: state.status === 'queued' ? STORYBOARD_MISSING_JOB_ERROR : STORYBOARD_RESTART_ERROR };
            recovered += 1;
          }
        }
      }
    }).catch((err) => {
      // One unreadable board must not leave the rest locked in flight.
      if (err?.code !== 'NOT_FOUND') console.error(`❌ Storyboard ${raw.id} run recovery failed: ${err.message}`);
    });
  }
  if (recovered) console.log(`🎬 Recovered ${recovered} interrupted storyboard panel run(s)`);
  return { recovered };
}

const runnableSteps = (board) => recipeRunOrder(effectiveRecipe(board)).filter((node) => RUNNABLE_TYPES.has(node.type));
const isPanelDrawing = (panel, steps) => steps.some((node) => IN_FLIGHT.has(panelNodeState(panel, node.id).status));
// A panel with no art and no frames on the way.
const isEmptyPanel = (panel, steps) => !panel.takes.length && !isPanelDrawing(panel, steps);
const emptyPanelIds = (board, steps) => board.beats.flatMap((beat) => beat.panels).filter((panel) => isEmptyPanel(panel, steps)).map((p) => p.id);
const batchView = (storyboardId, batch) => (batch ? { storyboardId, ...batch } : null);

async function stepLabel(node) {
  if (node.type === 'image') {
    return { nodeId: node.id, title: node.title, type: node.type, model: node.settings.imageModelId || 'Default image model', frames: node.settings.count };
  }
  const { provider, selectedModel } = await deps.resolveProvider({ providerId: node.settings.providerId || null, model: node.settings.model || null })
    .catch(() => ({ provider: null }));
  const model = provider ? [provider.name || provider.id, selectedModel].filter(Boolean).join(' · ') : 'No AI provider set up';
  return { nodeId: node.id, title: node.title, type: node.type, model, frames: 0 };
}

// Every panel with no frames on the way (Redraw all).
const idlePanelIds = (board, steps) => board.beats.flatMap((beat) => beat.panels)
  .filter((panel) => !isPanelDrawing(panel, steps)).map((p) => p.id);

/**
 * What "Make empty panels" or "Redraw all" would do, for the confirm that
 * names it: how many panels each would run on, and each node it runs with the
 * model it uses.
 */
export async function getMakeEmptyPlan(storyboardId) {
  const board = await getStoryboard(storyboardId);
  const steps = runnableSteps(board);
  const labels = await Promise.all(steps.map(stepLabel));
  return {
    batch: batchView(storyboardId, batches.get(storyboardId)),
    panelCount: emptyPanelIds(board, steps).length,
    allCount: idlePanelIds(board, steps).length,
    steps: labels,
  };
}

/**
 * Run the recipe on every panel with no art, one panel after another. A
 * prompt already written for a panel is kept (it may be the user's edit); an
 * LLM failure skips that panel's image so no frame is made from no prompt.
 * `redraw` runs it on every panel instead (a new art style): each prompt is
 * rewritten, one frame is drawn, and with `selectNew` it becomes the panel's
 * art; earlier takes stay. Answers at once; `storyboard:make-batch` reports
 * progress.
 */
export async function startMakeEmpty(storyboardId, { redraw = false, selectNew = false } = {}) {
  if (batches.has(storyboardId)) throw refuse('This board is already making its empty panels.', 'STORYBOARD_BATCH_RUNNING', 409);
  const board = await getStoryboard(storyboardId);
  const steps = runnableSteps(board);
  if (!steps.some((node) => node.type === 'image')) throw refuse('The recipe has no Image node, so there is nothing to make.');
  const panelIds = redraw ? idlePanelIds(board, steps) : emptyPanelIds(board, steps);
  if (!panelIds.length) throw refuse(redraw ? 'Every panel is already drawing.' : 'Every panel already has art.');
  // Re-checked after the read: two quick taps (or two tabs) both passed the first check.
  if (batches.has(storyboardId)) throw refuse('This board is already making its empty panels.', 'STORYBOARD_BATCH_RUNNING', 409);
  const batch = { runId: randomUUID(), status: 'running', redraw, total: panelIds.length, done: 0, failed: 0, startedAt: new Date().toISOString() };
  batches.set(storyboardId, batch);
  deps.emitBatch(batchView(storyboardId, batch));
  console.log(`🎬 Storyboard ${storyboardId.slice(0, 11)} ${redraw ? 'redrawing' : 'making'} ${panelIds.length} panel(s)`);
  runBatch(storyboardId, panelIds, { batch, redraw, selectNew })
    .catch((err) => console.error(`❌ Storyboard ${storyboardId.slice(0, 11)} empty-panel batch stopped: ${err.message}`))
    .finally(() => {
      batches.delete(storyboardId);
      deps.emitBatch(batchView(storyboardId, { ...batch, status: batch.status === 'canceling' ? 'canceled' : 'done' }));
    });
  return { batch: batchView(storyboardId, batch) };
}

export function cancelMakeEmpty(storyboardId, runId) {
  const batch = batches.get(storyboardId);
  if (!batch || (runId && batch.runId !== runId)) return false;
  if (batch.status === 'running') {
    // Keep the board reserved until the in-flight step has settled.
    batch.status = 'canceling';
    deps.emitBatch(batchView(storyboardId, batch));
  }
  return { ok: true, batch: batchView(storyboardId, batch) };
}

async function runBatch(storyboardId, panelIds, options) {
  const { batch } = options;
  for (const panelId of panelIds) {
    if (batch.status === 'canceling') break;
    const ok = await makePanel(storyboardId, panelId, options);
    if (batch.status === 'canceling') break;
    batch.done += 1;
    if (!ok) batch.failed += 1;
    deps.emitBatch(batchView(storyboardId, batch));
  }
}

/**
 * Run the recipe's steps on one panel, in order. Redrawing reruns every
 * writer and draws one frame (selected on landing with `selectNew`);
 * otherwise a prompt already written is kept and the image node makes its
 * usual count. Resolves to the board; a failed step throws its reason.
 */
async function runPanelSteps(storyboardId, panelId, steps, { redraw = false, selectNew = false, batch } = {}) {
  let next = await getStoryboard(storyboardId);
  for (const node of steps) {
    if (batch?.status === 'canceling') break;
    if (!redraw && node.type === 'llm' && panelNodeState(locate(next, panelId).panel, node.id).text.trim()) continue;
    next = redraw && node.type === 'image'
      ? await runImageNode(await getStoryboard(storyboardId), panelId, node, { count: 1, selectOnLand: selectNew, batch })
      : await runPanelNode(storyboardId, panelId, node.id, { batch });
    if (batch?.status === 'canceling') break;
    const state = panelNodeState(locate(next, panelId).panel, node.id);
    if (state.status === 'failed') throw refuse(`${node.title} failed: ${state.error || 'no reason given'}`, 'STORYBOARD_DRAW_FAILED', 502);
  }
  return next;
}

/** One panel's run; false when it was skipped or a node failed. A deleted board ends the batch. */
async function makePanel(storyboardId, panelId, options = {}) {
  const board = await getStoryboard(storyboardId);
  const steps = runnableSteps(board);
  const panel = board.beats.flatMap((beat) => beat.panels).find((p) => p.id === panelId);
  // Removed, or given art (or, redrawing, a run) since the batch started.
  if (!panel || (options.redraw ? isPanelDrawing(panel, steps) : !isEmptyPanel(panel, steps))) return false;
  try {
    await runPanelSteps(storyboardId, panelId, steps, options);
    return true;
  } catch (err) {
    if (err?.code === 'NOT_FOUND' && err.message.startsWith('Storyboard')) throw err;
    console.log(`🚫 Storyboard ${storyboardId.slice(0, 11)} panel ${panelId.slice(0, 12)} skipped: ${err.message}`);
    return false;
  }
}

/**
 * Draw one panel: the recipe runs on the panel's shot (an optional prompt
 * enhancer rewrites it first), and the image node draws one frame, which
 * becomes the panel's selected art (earlier takes stay). Resolves once the frame is
 * queued; `storyboard:make` follows it.
 */
export async function drawPanel(storyboardId, panelId) {
  const board = await getStoryboard(storyboardId);
  const steps = runnableSteps(board);
  if (!steps.some((node) => node.type === 'image')) throw refuse('The recipe has no Image node, so there is nothing to draw.');
  if (isPanelDrawing(locate(board, panelId).panel, steps)) throw refuse('This panel is already drawing.', 'STORYBOARD_PANEL_BUSY', 409);
  const next = await runPanelSteps(storyboardId, panelId, steps, { redraw: true, selectNew: true });
  console.log(`✏️ Storyboard ${storyboardId.slice(0, 11)} panel ${panelId.slice(0, 12)} drawing`);
  return next;
}
