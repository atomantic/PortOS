// Persists the Runway Creative task list in local storage, folding in the old single session record and capping its size.

import { safeReadJsonSession, safeReadJsonStorage, safeRemoveSession, safeWriteJsonStorage } from './safeStorage.js';

export const TASKS_KEY = 'portos-runway-creative-tasks';
// Pre-list builds kept one task in session storage; it is folded into the list on first read.
const LEGACY_SESSION_KEY = 'portos-runway-creative-task';
const MAX_TASKS = 20;
export const STALE_RUNNING_MS = 60 * 60 * 1000;

const isTask = (value) => !!value && typeof value === 'object' && typeof value.id === 'string' && !!value.id;

const allAudioOutputsSaved = (task) => {
  const saved = task.savedAudio ?? {};
  if (Array.isArray(task.outputs) && task.outputs.length > 0) {
    return task.outputs.every(({ index }) => Boolean(saved[index]));
  }
  return Object.keys(saved).length > 0;
};

// An unsaved finished result exists only in the Runway workspace, so it is never evicted.
export const isUnsaved = (task) => (
  task.status === 'running'
  || (task.status === 'ready' && !allAudioOutputsSaved(task))
);

export const isStaleRunningTask = (task, now = Date.now()) => {
  if (task?.status !== 'running' || !task.createdAt) return false;
  const created = Date.parse(task.createdAt);
  return Number.isFinite(created) && now - created >= STALE_RUNNING_MS;
};

export function loadTasks() {
  const stored = safeReadJsonStorage(TASKS_KEY, null);
  const list = Array.isArray(stored) ? stored.filter(isTask) : [];
  const legacy = safeReadJsonSession(LEGACY_SESSION_KEY);
  if (!isTask(legacy)) return list;
  safeRemoveSession(LEGACY_SESSION_KEY);
  const merged = list.some(task => task.id === legacy.id) ? list : [legacy, ...list];
  safeWriteJsonStorage(TASKS_KEY, merged);
  return merged;
}

export const saveTasks = (tasks) => safeWriteJsonStorage(TASKS_KEY, tasks);

// Returns the list with room for (1 + reserved) more tasks, or null when not enough evictable slots exist.
export function makeRoom(tasks, reserved = 0, isProtected = null) {
  const targetLength = MAX_TASKS - reserved;
  if (targetLength <= 0) return null;
  if (tasks.length < targetLength) return tasks;
  const next = [...tasks];
  while (next.length >= targetLength) {
    const index = next.findLastIndex(task => !isUnsaved(task) && !isProtected?.(task));
    if (index === -1) return null;
    next.splice(index, 1);
  }
  return next;
}
