import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';

/**
 * Ephemeral, machine-local undo stack for Music Video board edits (merge, split,
 * delete, reorder, retime, cut-on-lyrics, vary-wipes, add, AI Plan re-plan).
 *
 * Kept in memory rather than on the stored project record so board snapshots
 * never bloat the Postgres JSONB row or trigger peer sync. Snapshots capture
 * only the board fields a structural edit can change (`scenes`, `songRevision`,
 * and `productionReview` shot approvals), leaving large review history
 * untouched.
 *
 * Undo is a per-shot three-way merge (before the edit, after it, now): fields
 * the edit changed go back, everything else (takes that landed, prompt edits
 * on other fields or shots) is kept.
 */

const MAX_ENTRIES_PER_PROJECT = 20;

const stacks = new Map();

function snapshotForUndo(project, label, after) {
  const productionReview = project?.productionReview || null;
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
    if (Object.hasOwn(before, field)) merged[field] = structuredClone(before[field]);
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
    throw new ServerError(`Shot ${index + 1} has new work since this edit, so it was not undone.`, { status: 409, code: 'BOARD_CHANGED_SINCE_EDIT' });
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

/** Apply a saved undo entry onto the current stored project record without touching review history. */
export function applyBoardUndoEntry(current, entry) {
  const scenes = entry.afterScenes ? undoScenes(current.scenes || [], entry) : structuredClone(entry.scenes);
  const next = { ...current, scenes };
  if (entry.hasSongRevision) next.songRevision = structuredClone(entry.songRevision);
  else delete next.songRevision;
  if (entry.hasApprovals || entry.hasShotApprovals || current.productionReview) {
    const productionReview = { ...(current.productionReview || {}) };
    if (entry.hasApprovals) productionReview.approvals = structuredClone(entry.approvals);
    else delete productionReview.approvals;
    if (entry.hasShotApprovals) productionReview.shotApprovals = structuredClone(entry.shotApprovals);
    else delete productionReview.shotApprovals;
    next.productionReview = productionReview;
  }
  return next;
}

/** Drop a project's undo stack (called on delete and between tests). */
export function clearBoardUndo(projectId = null) {
  if (projectId) stacks.delete(projectId);
  else stacks.clear();
}
