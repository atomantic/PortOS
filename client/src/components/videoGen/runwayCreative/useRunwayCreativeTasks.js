import { useEffect, useRef, useState } from 'react';
import { loadTasks, makeRoom, saveTasks, TASKS_KEY } from '../../../lib/runwayCreativeTasks.js';
import { runwayCreativeGenerate } from '../../../services/apiRunwayCreative.js';
import { RUNWAY_CREATIVE_OPTIONS as OPTIONS } from './runwayCreativeConstants.js';

const isTaskActionKey = (id) => (key) => (
  key === `task-status:${id}`
  || key === `task-import:${id}`
  || key.startsWith(`task-import:${id}:`)
  || key === `task-remix:${id}`
);

export default function useRunwayCreativeTasks({ act, isPending, refreshUsage }) {
  const [tasks, setTasks] = useState(loadTasks);
  const tasksRef = useRef(tasks);
  const reservedSlotsRef = useRef(0);
  const commitTasks = (next) => {
    tasksRef.current = next;
    setTasks(next);
    saveTasks(next);
  };
  // Update one card by id (via value, functional merger, or null to drop) against the latest list so concurrent writes never clobber each other.
  const changeTask = (id, valueOrUpdater) => {
    if (valueOrUpdater === null && isPending?.(isTaskActionKey(id))) return;
    const isUpdater = typeof valueOrUpdater === 'function';
    let changed = false;
    let updated = false;
    const next = isUpdater
      ? tasksRef.current.flatMap((item) => {
          if (item.id !== id) return [item];
          changed = true;
          const result = valueOrUpdater(item);
          if (result) { updated = true; return [result]; }
          return [];
        })
      : valueOrUpdater
        ? tasksRef.current.map((item) => {
            if (item.id !== id) return item;
            changed = true;
            updated = true;
            return valueOrUpdater;
          })
        : tasksRef.current.filter((item) => {
            if (item.id !== id) return true;
            changed = true;
            return false;
          });
    if (!changed) return;
    commitTasks(next);
    if (updated) void refreshUsage();
  };

  // Another tab owns the same list; adopt its writes.
  useEffect(() => {
    const adopt = (event) => {
      if (event.key !== TASKS_KEY && event.key !== null) return;
      const next = loadTasks();
      tasksRef.current = next;
      setTasks(next);
      void refreshUsage();
    };
    window.addEventListener('storage', adopt);
    return () => window.removeEventListener('storage', adopt);
  }, [refreshUsage]);

  const isTaskPending = (task) => Boolean(isPending?.(isTaskActionKey(task.id)));
  const requireRoom = (excludeId = null) => {
    const base = excludeId ? tasksRef.current.filter(item => item.id !== excludeId) : tasksRef.current;
    const room = makeRoom(base, reservedSlotsRef.current, isTaskPending);
    if (!room) throw new Error('All 20 Runway results are still unsaved. Save or clear one first.');
    return room;
  };
  // Lists a task this browser never recorded (a lost submit response, another browser). Nothing is submitted.
  const retrieve = ({ taskId, kind: taskKind, model: taskModel, at }) => act(`retrieve:${taskId}`, async () => {
    const room = requireRoom(taskId);
    commitTasks([{
      id: taskId, kind: taskKind, model: taskModel, status: 'running',
      createdAt: at || new Date().toISOString(),
    }, ...room]);
  });
  const generate = (input, videoFile) => act('generate', async () => {
    requireRoom();
    reservedSlotsRef.current += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      reservedSlotsRef.current = Math.max(0, reservedSlotsRef.current - 1);
    };
    try {
      let body = input;
      if (videoFile) {
        body = new FormData();
        for (const [key, value] of Object.entries(input)) body.set(key, value);
        body.set('video', videoFile);
      }
      // A refused submission is recorded too, so the total is re-read either way.
      const result = await runwayCreativeGenerate(body, OPTIONS).finally(() => { void refreshUsage(); });
      // Release this generate's reservation right before claiming the slot against the latest list.
      release();
      const { id: resultId, kind: resultKind } = result;
      const base = tasksRef.current.filter(item => item.id !== resultId);
      // Never throw after a paid provider submission succeeds; overflow capacity rather than lose the receipt.
      const current = makeRoom(base, reservedSlotsRef.current, isTaskPending) ?? base;
      const task = { ...input, id: resultId, kind: resultKind, status: 'running', createdAt: new Date().toISOString() };
      if (videoFile) task.uploadedReference = true;
      commitTasks([task, ...current]);
    } finally {
      release();
    }
  });

  return { tasks, changeTask, retrieve, generate };
}
