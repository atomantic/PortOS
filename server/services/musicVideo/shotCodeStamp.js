/**
 * Which state of the code drew a Music Video clip, and so whether the code changed since.
 *
 * The state is two short hashes kept on the clip (`take.code`): one of the version's own files with its command, one
 * of the files shared by all shots. File times could not say it: a copy of a project gives every file a new one.
 * Notes (`.md`) draw nothing.
 */
import { lstat } from 'node:fs/promises';
import { sha256File, sha256Text } from '../../lib/fileCore.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { indexShotCodeFiles, sharedShotCodeFiles, shotCodeClip, shotCodeFiles, shotCodeOriginalPath, shotCodeUses, shotCodeVersions } from '../../lib/musicVideo/musicVideoShotCode.js';
import { fillShotCodeCommand } from '../../lib/musicVideo/musicVideoShotCodeCommand.js';
import { walkShotCode } from './shotCodeStore.js';

// project id → path → { revision, hash }, so that only a file that changed is read again.
const known = new Map();
// A second reader waits for the first and finds its hashes.
const inTurn = createRecordWriteQueue();

const hashFiles = (projectId, files) => inTurn(projectId, async () => {
  const before = known.get(projectId), now = new Map();
  for (const { path, absolute, revision } of files) {
    const kept = before?.get(path);
    now.set(path, kept?.revision === revision ? kept : { revision, hash: await sha256File(absolute) });
  }
  known.set(projectId, now);
  return now;
});

const physicalIdentity = async path => {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Code file changed during verification');
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
};

// Fresh authority is distinct from the inexpensive UI cache. Outside writers
// can preserve mtime and byte length, so hash every file and verify the walked
// manifest across the complete read.
async function freshHashes(projectId, files) {
  const hashes = new Map(), identities = new Map();
  for (const { path, absolute } of files) {
    const before = await physicalIdentity(absolute);
    const hash = await sha256File(absolute);
    if (await physicalIdentity(absolute) !== before) throw new Error('Code file changed during verification');
    hashes.set(path, { hash });
    identities.set(path, before);
  }
  const current = (await walkShotCode(projectId)).filter(({ path }) => !/\.md$/i.test(path));
  if (current.length !== files.length) throw new Error('Code files changed during verification');
  for (const { path, absolute } of current) {
    if (identities.get(path) !== await physicalIdentity(absolute)) throw new Error('Code file changed during verification');
  }
  return { hashes, manifest: sha256Text(JSON.stringify([...identities])) };
}

/** Reads the project's code once (or reuses pre-walked `files`). Answers `stampOf({ code, startSec, endSec })` → `{ files, shared }`, where `code` is a shot's code or one of its versions. */
export async function readShotCodeStamps(project, { files: walked = null, fresh = false } = {}) {
  const files = (walked ?? await walkShotCode(project.id)).filter(({ path }) => !/\.md$/i.test(path));
  const index = indexShotCodeFiles(files);
  const verified = fresh ? await freshHashes(project.id, files) : null;
  const hashes = verified?.hashes ?? await hashFiles(project.id, files);
  const stamp = (list, ...more) => sha256Text(JSON.stringify([...list.map(({ path }) => [shotCodeOriginalPath(path) || path, hashes.get(path).hash]).sort(([a], [b]) => (a < b ? -1 : 1)), ...more])).slice(0, 16);
  const shared = stamp(sharedShotCodeFiles(files, shotCodeUses(project.scenes, index)));
  const stampOf = ({ code, startSec, endSec }) => ({
    files: stamp(shotCodeFiles(code, index), fillShotCodeCommand(code?.run || '', { out: '{out}', startSec, endSec })), shared,
  });
  if (verified) stampOf.manifest = verified.manifest;
  return stampOf;
}

/** The versions whose code changed after their clip was drawn: `{ [sceneId]: { [version id]: 'own' | 'shared' } }`. */
export async function changedShotCode(project, { files = null, sceneId = null } = {}) {
  const scenes = sceneId ? (project.scenes || []).filter((scene) => scene.sceneId === sceneId) : (project.scenes || []);
  const drawn = scenes.flatMap((scene) => shotCodeVersions(scene.code)
    .map((version) => ({ scene, version, by: shotCodeClip(scene, version.id)?.code }))).filter(({ by }) => by?.files);
  if (!drawn.length) return {};
  const stampOf = await readShotCodeStamps(project, { files });
  const changed = {};
  for (const { scene: { sceneId: id, startSec, endSec }, version, by } of drawn) {
    const { files: filesStamp, shared } = stampOf({ code: version, startSec, endSec });
    const what = filesStamp !== by.files ? 'own' : shared !== by.shared ? 'shared' : null;
    if (what) changed[id] = { ...changed[id], [version.id]: what };
  }
  return changed;
}
