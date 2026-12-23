/**
 * Keeps the model.py a World Builder run replaces in a published model, so a restart in the middle of the run puts it back.
 *
 * The run itself puts it back when it publishes nothing; until it settles, the replaced source waits beside src/.
 *
 * Storage: `ephemeral-file` (`<workspace>/replaced-source.json`, see workspace.js), gone once the run settles.
 */
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../../lib/fileCore.js';
import { readJSONFileStrict } from '../../lib/jsonIo.js';
import { PATHS } from '../../lib/paths.js';
import { readBlenderModelFile, writeBlenderModelFile } from './models.js';
import { getModel } from './store.js';
import { BLENDER_MODEL_ID, blenderModelWorkspaceDir } from './workspace.js';

const keptFile = (id) => join(blenderModelWorkspaceDir(id), 'replaced-source.json');

/** Keep `original` before the run writes `written` over it; `publishedBuildId` is the build it belongs to. */
export const keepReplacedSource = (id, { original, written, publishedBuildId }) =>
  atomicWrite(keptFile(id), JSON.stringify({ original, written, publishedBuildId }));

export const dropReplacedSource = (id) => rm(keptFile(id), { force: true });

const readModelPy = (id) => readBlenderModelFile(id, 'model.py').then((file) => file.content, (error) => {
  if (error?.status === 404) return null;
  throw error;
});

/** On boot: put back what an interrupted run replaced, unless it published or a person edited the script since. */
export async function restoreReplacedSources() {
  const names = await readdir(PATHS.blenderModels).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let recovered = 0;
  for (const id of names.filter((name) => BLENDER_MODEL_ID.test(name))) {
    const { value: kept } = await readJSONFileStrict(keptFile(id));
    if (!kept) continue;
    const interrupted = (await getModel(id))?.publishedBuildId === kept.publishedBuildId;
    if (interrupted && await readModelPy(id) === kept.written) {
      await writeBlenderModelFile(id, 'model.py', kept.original);
      recovered += 1;
    }
    await dropReplacedSource(id);
  }
  return { recovered };
}
