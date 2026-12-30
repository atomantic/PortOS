/**
 * Ephemeral, machine-local undo stack for Music Video board edits (merge, split,
 * delete, reorder, retime, cut-on-lyrics, vary-wipes, add, AI Plan re-plan).
 *
 * Kept in memory rather than on the stored project record so board snapshots
 * never bloat the Postgres JSONB row or trigger peer sync. Snapshots capture
 * only the board fields a structural edit can change (`scenes`, `songRevision`,
 * and `productionReview` shot approvals and storyboard rows), leaving large
 * review history untouched.
 *
 * Undo is a per-shot three-way merge (before the edit, after it, now): fields
 * the edit changed go back, everything else (takes that landed, prompt edits
 * on other fields or shots, approvals given since) is kept. Entries recorded
 * without an `after` board restore the whole snapshot.
 */
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';

const MAX_ENTRIES_PER_PROJECT = 20;

const stacks = new Map();

// A board field as a value, `undefined` when the record does not carry it.
const reviewField = (project, field) => project?.productionReview?.[field];
const storyboardRows = (project) => project?.productionReview?.draft?.storyboard;

function snapshotForUndo(project, label, after) {
  const productionReview = project?.productionReview || null;
  const hasAfter = Boolean(after) && typeof after === 'object';
  return {
    label,
    scenes: structuredClone(project?.scenes || []),
    afterScenes: Array.isArray(after?.scenes) ? structuredClone(after.scenes) : null,
    hasSongRevision: Object.hasOwn(project || {}, 'songRevision'),
    songRevision: project?.songRevision !== undefined ? structuredClone(project.songRevision) : undefined,
    hasApprovals: Boolean(productionReview && Object.hasOwn(productionReview, 'approvals')),
    approvals: productionReview?.approvals !== undefined ? structuredClone(productionReview.approvals) : undefined,
    hasShotApprovals: Boolean(productionReview && Object.hasOwn(productionReview, 'shotApprovals')),
    shotApprovals: productionReview?.shotApprovals !== undefined ? structuredClone(productionReview.shotApprovals) : undefined,
    // The post-edit values of the whole-board fields, so undo can tell whether the edit itself changed them.
    hasAfterBoard: hasAfter,
    afterSongRevision: hasAfter && after.songRevision !== undefined ? structuredClone(after.songRevision) : undefined,
    afterApprovals: hasAfter && reviewField(after, 'approvals') !== undefined ? structuredClone(reviewField(after, 'approvals')) : undefined,
    afterShotApprovals: hasAfter && reviewField(after, 'shotApprovals') !== undefined ? structuredClone(reviewField(after, 'shotApprovals')) : undefined,
    // The storyboard rows a cut, split, merge or reorder rewrites with the shots.
    storyboard: structuredClone(storyboardRows(project) ?? []),
    afterStoryboard: hasAfter ? structuredClone(storyboardRows(after) ?? []) : undefined,
    // Timeline audio layers: undone only by an edit that recorded both sides (a layer split or duplicate).
    audioLayers: structuredClone(project?.audioLayers ?? []),
    afterAudioLayers: hasAfter && after.audioLayers !== undefined ? structuredClone(after.audioLayers) : undefined,
  };
}

/** Record the board before (and, when known, after) an edit for `projectId`, capped at `MAX_ENTRIES_PER_PROJECT`. */
export function recordBoardUndo(projectId, { label, before, after = null }) {
  if (!projectId || !before) return;
  const entry = snapshotForUndo(before, label, after);
  const stack = stacks.get(projectId) || [];
  stack.push(entry);
  if (stack.length > MAX_ENTRIES_PER_PROJECT) stack.splice(0, stack.length - MAX_ENTRIES_PER_PROJECT);
  stacks.set(projectId, stack);
}

/** Summary surfaced on the presented project (`{ count, label }`) or `null` when empty. */
export function peekBoardUndo(projectId) {
  const stack = projectId ? stacks.get(projectId) : null;
  if (!stack?.length) return null;
  return { count: stack.length, label: stack[stack.length - 1].label };
}

/** Pop the most recent undo entry for `projectId`, or `null` when empty. */
export function popBoardUndo(projectId) {
  const stack = projectId ? stacks.get(projectId) : null;
  if (!stack?.length) return null;
  const entry = stack.pop();
  if (!stack.length) stacks.delete(projectId);
  return entry;
}

/** True when the entry changed only timeline audio layers (shots untouched), so it is independent of a storyboard the shots follow. */
export const isLayerOnlyUndoEntry = (entry) => Boolean(entry?.afterScenes) && isDeepStrictEqual(entry.scenes, entry.afterScenes);

/** Put a popped entry back on top (used when restoring fails so the snapshot is not lost). */
export function restoreBoardUndoEntry(projectId, entry) {
  if (!projectId || !entry) return;
  const stack = stacks.get(projectId) || [];
  stack.push(entry);
  if (stack.length > MAX_ENTRIES_PER_PROJECT) stack.splice(0, stack.length - MAX_ENTRIES_PER_PROJECT);
  stacks.set(projectId, stack);
}

const byShotId = (scenes) => new Map(scenes.map((scene) => [scene.sceneId, scene]));

// Put back the fields the edit changed on one shot; every other field keeps its current value.
function undoShotFields(before, after, now) {
  const merged = { ...now };
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[field], after[field])) continue;
    // Opening length and sound share one object. Undoing a moved cut must keep later mix edits.
    if (field === 'preMusic' && before[field] && after[field] && now[field]) {
      merged[field] = undoShotFields(before[field], after[field], now[field]);
    } else if (Object.hasOwn(before, field)) merged[field] = structuredClone(before[field]);
    else delete merged[field];
  }
  return merged;
}

/**
 * The shot list with the edit undone shot by shot. Shots the edit removed come back, shots it
 * created go away (refused when they gained work since), shots added later stay after their
 * current neighbour. Refuses with BOARD_CHANGED_SINCE_EDIT before anything is written.
 */
function undoScenes(currentScenes, entry) {
  const before = byShotId(entry.scenes);
  const after = byShotId(entry.afterScenes);
  const now = byShotId(currentScenes);
  currentScenes.forEach((scene, index) => {
    if (before.has(scene.sceneId) || !after.has(scene.sceneId) || isDeepStrictEqual(scene, after.get(scene.sceneId))) return;
    throw new ServerError(`Shot ${index + 1} has new work since this edit, so it was not undone and was removed from Undo.`, { status: 409, code: 'BOARD_CHANGED_SINCE_EDIT' });
  });
  const restored = [];
  for (const scene of entry.scenes) {
    const current = now.get(scene.sceneId);
    if (current && after.has(scene.sceneId)) restored.push(undoShotFields(scene, after.get(scene.sceneId), current));
    else if (current) restored.push(current);
    else if (!after.has(scene.sceneId)) restored.push(structuredClone(scene));
  }
  // A shot the edit left alone but a later change removed stays removed (it is in `before` and `after`, not `now`).
  const placed = new Set(restored.map((scene) => scene.sceneId));
  const result = [...restored];
  let anchor = null;
  for (const scene of currentScenes) {
    if (placed.has(scene.sceneId)) { anchor = scene.sceneId; continue; }
    if (after.has(scene.sceneId)) continue;
    const at = anchor === null ? 0 : result.findIndex((shot) => shot.sceneId === anchor) + 1;
    result.splice(at, 0, scene);
    anchor = scene.sceneId;
  }
  return result;
}

const rowKey = (row) => row?.sceneId || row?.id;

// Row by row, as the shots: a row the edit removed comes back at its place, one it created goes, and
// one it changed gets those fields back. A row written since the edit keeps its text.
function undoStoryboard(currentRows, entry) {
  const before = new Map(entry.storyboard.map((row) => [rowKey(row), row]));
  const after = new Map(entry.afterStoryboard.map((row) => [rowKey(row), row]));
  const rows = currentRows.filter((row) => before.has(rowKey(row)) || !after.has(rowKey(row)))
    .map((row) => (before.has(rowKey(row)) && after.has(rowKey(row)) ? undoShotFields(before.get(rowKey(row)), after.get(rowKey(row)), row) : row));
  entry.storyboard.forEach((row, index) => {
    if (after.has(rowKey(row)) || rows.some((held) => rowKey(held) === rowKey(row))) return;
    const previous = index > 0 ? rows.findIndex((held) => rowKey(held) === rowKey(entry.storyboard[index - 1])) : -1;
    rows.splice(previous + 1, 0, structuredClone(row));
  });
  return rows;
}

// Per shot: a shot approval the edit changed (or created, or removed) goes back; every other shot keeps its current approval.
function undoShotApprovals(entry, current) {
  const before = entry.shotApprovals || {};
  const after = entry.afterShotApprovals || {};
  const merged = { ...current };
  for (const sceneId of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[sceneId], after[sceneId])) continue;
    if (Object.hasOwn(before, sceneId)) merged[sceneId] = structuredClone(before[sceneId]);
    else delete merged[sceneId];
  }
  return merged;
}

// The edit's own change to a whole-board field goes back; a field it left alone keeps its current value.
const editChanged = (entry, field, afterField) => !isDeepStrictEqual(entry[field], entry[afterField]);

// The layers an edit changed go back only while they are still as the edit left them; a later layer move or
// trim would be lost by the restore, so that refuses before anything is written.
function undoAudioLayers(current, entry) {
  if (!isDeepStrictEqual(current.audioLayers ?? [], entry.afterAudioLayers ?? [])) {
    throw new ServerError('The audio layers changed since this edit, so it was not undone and was removed from Undo.', { status: 409, code: 'BOARD_CHANGED_SINCE_EDIT' });
  }
  return structuredClone(entry.audioLayers);
}

/** Apply a saved undo entry onto the current stored project record without touching review history. */
export function applyBoardUndoEntry(current, entry) {
  const merging = Boolean(entry.hasAfterBoard);
  const scenes = entry.afterScenes ? undoScenes(current.scenes || [], entry) : structuredClone(entry.scenes);
  const next = { ...current, scenes };
  if (merging && entry.afterAudioLayers !== undefined && editChanged(entry, 'audioLayers', 'afterAudioLayers')) {
    next.audioLayers = undoAudioLayers(current, entry);
  }
  if (!merging || editChanged(entry, 'songRevision', 'afterSongRevision')) {
    if (entry.hasSongRevision) next.songRevision = structuredClone(entry.songRevision);
    else delete next.songRevision;
  }
  if (entry.hasApprovals || entry.hasShotApprovals || current.productionReview) {
    const productionReview = { ...(current.productionReview || {}) };
    if (!merging || editChanged(entry, 'approvals', 'afterApprovals')) {
      if (entry.hasApprovals) productionReview.approvals = structuredClone(entry.approvals);
      else delete productionReview.approvals;
    }
    if (!merging) {
      if (entry.hasShotApprovals) productionReview.shotApprovals = structuredClone(entry.shotApprovals);
      else delete productionReview.shotApprovals;
    } else if (editChanged(entry, 'shotApprovals', 'afterShotApprovals')) {
      const merged = undoShotApprovals(entry, productionReview.shotApprovals);
      if (!entry.hasShotApprovals && !Object.keys(merged).length) delete productionReview.shotApprovals;
      else productionReview.shotApprovals = merged;
    }
    if (merging && productionReview.draft && editChanged(entry, 'storyboard', 'afterStoryboard')) {
      productionReview.draft = { ...productionReview.draft, storyboard: undoStoryboard(productionReview.draft.storyboard ?? [], entry) };
    }
    next.productionReview = productionReview;
  }
  return next;
}

/** Drop a project's undo stack (called on delete and between tests). */
export function clearBoardUndo(projectId = null) {
  if (projectId) stacks.delete(projectId);
  else stacks.clear();
}
