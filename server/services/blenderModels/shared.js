/** Blender-model accessors shared by build, bake, review, compare and references: the model lookup and the tolerant JSON read. */
import { readFile } from 'node:fs/promises';
import { blenderRefusal } from '../blenderWorkspace/containment.js';
import * as store from './store.js';
import { assertBlenderModelId } from './workspace.js';

export const notFound = (message) => blenderRefusal(message, 'NOT_FOUND', 404);

/** The stored model for an id, or a 404 refusal; an invalid id is refused before the store is read. */
export async function requireModel(id) {
  assertBlenderModelId(id);
  const model = await store.getModel(id);
  if (!model) throw notFound('Blender model not found');
  return model;
}

/** Parsed JSON file, or null when it is missing or unparseable. */
export const readJson = async (path) => {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
};
