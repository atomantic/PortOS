import { useEffect, useRef, useState } from 'react';
import { loadTasks, makeRoom, saveTasks, TASKS_KEY } from '../../../lib/runwayCreativeTasks.js';
import { runwayCreativeGenerate } from '../../../services/apiRunwayCreative.js';
import { RUNWAY_CREATIVE_OPTIONS as OPTIONS } from './runwayCreativeConstants.js';

export default function useRunwayCreativeTasks({ act, refreshUsage }) {
  const [tasks, setTasks] = useState(loadTasks);
  const tasksRef = useRef(tasks);
  const commitTasks = (next) => {
    tasksRef.current = next;
    setTasks(next);
    saveTasks(next);
  };
  // Replace one card by id (or drop it with null) against the latest list, so concurrent cards never overwrite each other.
  const changeTask = (id, value) => {
    commitTasks(value
      ? tasksRef.current.map(item => item.id === id ? value : item)
      : tasksRef.current.filter(item => item.id !== id));
    if (value) void refreshUsage();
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

  const requireRoom = () => {
    const room = makeRoom(tasksRef.current);
    if (!room) throw new Error('All 20 Runway results are still unsaved. Save or clear one first.');
    return room;
  };
  // Lists a task this browser never recorded (a lost submit response, another browser). Nothing is submitted.
  const retrieve = ({ taskId, kind: taskKind, model: taskModel, at }) => act(`retrieve:${taskId}`, async () => {
    commitTasks([{
      id: taskId, kind: taskKind, model: taskModel, status: 'running',
      createdAt: at || new Date().toISOString(),
    }, ...requireRoom()]);
  });
  const generate = (input, videoFile) => act('generate', async () => {
    requireRoom();
    let body = input;
    if (videoFile) {
      body = new FormData();
      for (const [key, value] of Object.entries(input)) body.set(key, value);
      body.set('video', videoFile);
    }
    // A refused submission is recorded too, so the total is re-read either way.
    const result = await runwayCreativeGenerate(body, OPTIONS).finally(() => { void refreshUsage(); });
    // Re-read after the await so a card changed meanwhile is kept.
    const current = makeRoom(tasksRef.current) ?? tasksRef.current;
    const task = { ...input, id: result.id, kind: result.kind, status: 'running', createdAt: new Date().toISOString() };
    if (videoFile) task.uploadedReference = true;
    commitTasks([task, ...current.filter(item => item.id !== result.id)]);
  });

  return { tasks, changeTask, retrieve, generate };
}
