/**
 * Custom benchmark tasks: animated-film briefs the person writes beside the built-in Last Resort benchmark, offered by the
 * HTML Pages and Code Animation task pickers and runnable on any model like the built-in ones.
 *
 * Storage: `file-primary` — `data/html-story-tasks.json`, a short list the person edits in the task library (or by hand).
 * Machine-local and not federated, like the runs it starts. A run copies the task it ran, so editing or deleting a task
 * never changes what an earlier run was asked.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, PATHS, readJSONFileStrict } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { HTML_STORY_CUSTOM_ID_RE, htmlStoryCustomChallenge } from '../../lib/htmlStoryBench.js';

const TASKS_FILE = join(PATHS.data, 'html-story-tasks.json');

const notFound = (id) => new ServerError(`No custom benchmark task ${id}`, { status: 404, code: 'HTML_STORY_TASK_NOT_FOUND' });

// A file that exists but does not parse is never read as empty: the next write would erase the person's tasks.
async function readTasks() {
  const { ok, value } = await readJSONFileStrict(TASKS_FILE, { tasks: [] });
  if (!ok) throw new ServerError('The custom benchmark task file could not be read. Fix or move data/html-story-tasks.json.', { status: 500, code: 'HTML_STORY_TASKS_UNREADABLE' });
  return Array.isArray(value?.tasks) ? value.tasks.filter((task) => HTML_STORY_CUSTOM_ID_RE.test(task?.id)) : [];
}

// Writes are serialized so two quick edits never lose one another.
const queueWrite = createFileWriteQueue();
export const withLiveRestore = (restore) => queueWrite(() => restore());
const mutate = (change) => queueWrite(async () => {
  const { tasks, result } = change(await readTasks());
  await atomicWrite(TASKS_FILE, `${JSON.stringify({ tasks }, null, 2)}\n`);
  return result;
});

/** Every custom task as a story challenge, newest first. */
export async function listCustomChallenges() {
  const tasks = await readTasks();
  return tasks.map(htmlStoryCustomChallenge).reverse();
}

/** One custom task as a story challenge, or null for an unknown or malformed id. */
export async function getCustomChallenge(id) {
  if (!HTML_STORY_CUSTOM_ID_RE.test(String(id))) return null;
  const task = (await readTasks()).find((item) => item.id === id);
  return task ? htmlStoryCustomChallenge(task) : null;
}

/** Save a new task from validated fields; returns it as a story challenge. */
export function createCustomTask({ title, mode, durationSec, brief }) {
  const now = new Date().toISOString();
  const task = { id: `custom-${randomUUID()}`, title, mode, durationSec, brief, createdAt: now, updatedAt: now };
  return mutate((tasks) => ({ tasks: [...tasks, task], result: htmlStoryCustomChallenge(task) })).then((saved) => {
    console.log(`🎬 Benchmark task saved: ${task.id}`);
    return saved;
  });
}

/** Replace a task's fields; runs already made from it keep the copy they ran. */
export function updateCustomTask(id, { title, mode, durationSec, brief }) {
  return mutate((tasks) => {
    const index = tasks.findIndex((task) => task.id === id);
    if (index === -1) throw notFound(id);
    const task = { ...tasks[index], title, mode, durationSec, brief, updatedAt: new Date().toISOString() };
    return { tasks: tasks.map((item, i) => (i === index ? task : item)), result: htmlStoryCustomChallenge(task) };
  });
}

/** Remove a task; runs made from it keep their copy. */
export function deleteCustomTask(id) {
  return mutate((tasks) => {
    if (!tasks.some((task) => task.id === id)) throw notFound(id);
    return { tasks: tasks.filter((task) => task.id !== id), result: { id } };
  }).then((result) => {
    console.log(`🎬 Benchmark task removed: ${id}`);
    return result;
  });
}
