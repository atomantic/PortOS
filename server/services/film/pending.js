/**
 * Machine-local preview/final batch intent. Callers serialize via the project queue.
 *
 * Storage: `ephemeral-file` — `renders/pending.json`, never federated, cloned or
 * backed up. A batch-resume marker removed on settlement/cancel; absence means no
 * interrupted batch, so no seed or migration. An entry is `{ quality, shotIds,
 * attempt, forced? }`: `attempt` counts restarts since a shot last finished, and
 * `forced` names the shots to render again although their render is current.
 */
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../../lib/fileCore.js';
import { readJSONFileStrict } from '../../lib/jsonIo.js';
import { MUSIC_VIDEO_BLENDER_SHOT_ID } from '../../lib/musicVideo/musicVideoBlender.js';
import { assertInsideWithoutSymlinks, blenderRendersDir, blenderWorkspaceDir } from './workspace.js';

async function pendingFile(owner) {
  const file = join(blenderRendersDir(owner), 'pending.json');
  await assertInsideWithoutSymlinks(blenderWorkspaceDir(owner), file);
  return file;
}

const isShotIds = (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && MUSIC_VIDEO_BLENDER_SHOT_ID.test(id));

export async function readPendingBlenderRenders(owner) {
  const { ok, value } = await readJSONFileStrict(await pendingFile(owner));
  if (!ok) throw new Error('Blender pending renders could not be read');
  if (value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => !['preview', 'final'].includes(entry?.quality)
    || !isShotIds(entry.shotIds) || !isShotIds(entry.forced ?? [])
    || !Number.isInteger(entry.attempt) || entry.attempt < 0)
    || new Set(value.map((entry) => entry.quality)).size !== value.length) {
    throw new Error('Blender pending renders are malformed');
  }
  return value;
}

export async function writePendingBlenderRenders(owner, entries) {
  const file = await pendingFile(owner);
  const pending = entries.filter((entry) => entry.shotIds.length).map(({ forced = [], ...entry }) => {
    const kept = forced.filter((id) => entry.shotIds.includes(id));
    return kept.length ? { ...entry, forced: kept } : entry;
  });
  if (!pending.length) {
    await unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    return;
  }
  await mkdir(blenderRendersDir(owner), { recursive: true });
  await atomicWrite(file, JSON.stringify(pending));
}

/** Drop shots from a batch. `rendered`: they finished, so the batch may be resumed again in full. */
export async function removePendingBlenderShots(owner, quality, shotIds, { rendered = false } = {}) {
  if (quality === 'still' || quality === 'sheet') return;
  const removed = new Set(shotIds);
  const entries = await readPendingBlenderRenders(owner);
  await writePendingBlenderRenders(owner, entries.map((entry) => entry.quality === quality
    ? { ...entry, shotIds: entry.shotIds.filter((id) => !removed.has(id)), ...(rendered ? { attempt: 0 } : {}) } : entry));
}
