// Music Video audio layer edits: split, duplicate, use original voice, and freeing a stored file once no layer names it.

import { ServerError } from '../../../lib/errorHandler.js';
import { deleteMusicTrack } from '../../pipeline/musicLibrary.js';
import { duplicateAudioLayer, layerFileReferences, layerOwnedFilename, projectAudioLayers, splitAudioLayer, useOriginalAudioLayerFile } from '../audioLayers.js';
import { editProjectAudioLayers } from '../projects/projectBoardEdits.js';
import { getStoredProjectRecord, listProjects } from '../projects/projects.js';

/** Replace a layer with two on the same file, cut at song time `atSec` → `{ layers: [first, second], edit }`. */
export async function splitProjectAudioLayer(projectId, layerId, atSec) {
  const { layer, added, edit } = await editProjectAudioLayers(projectId, 'split audio layer', (stored) => splitAudioLayer(stored, layerId, atSec));
  console.log(`✂️ Audio layer split in ${projectId.slice(0, 8)} at ${atSec}s`);
  return { layers: [layer, added], edit };
}

/** A second layer on the same file at song time `atSec` → `{ layer, edit }`. */
export async function duplicateProjectAudioLayer(projectId, layerId, atSec) {
  const { added, edit } = await editProjectAudioLayers(projectId, 'duplicate audio layer', (stored) => duplicateAudioLayer(stored, layerId, atSec));
  console.log(`🎚️ Audio layer duplicated in ${projectId.slice(0, 8)} at ${atSec}s`);
  return { layer: added, edit };
}

/** Switch a layer back to the file it was isolated from → `{ layer, edit }`. */
export async function useOriginalProjectAudioLayer(projectId, layerId) {
  const { layer, edit } = await editProjectAudioLayers(projectId, 'use original audio', (stored) => useOriginalAudioLayerFile(stored, layerId));
  console.log(`🎚️ Audio layer back on its original file in ${projectId.slice(0, 8)}`);
  return { layer, edit };
}

/**
 * Delete the stored files the `removed` layers owned that no layer of any project or saved cut names any more.
 * A stem from the shared separation cache is never a layer's to delete (layerOwnedFilename); a file a
 * remaining layer, another project, or a project's song or vocal stem still uses stays.
 */
export async function releaseUnreferencedLayerFiles(projectId, removed) {
  const candidates = new Set(removed.map(layerOwnedFilename));
  if (!candidates.size) return [];
  const { listCutEdits } = await import('../cuts/cutStore.js');
  const [projects, cuts] = await Promise.all([listProjects({ stored: true }), listCutEdits()]);
  const inUse = new Set();
  for (const project of [...projects, ...cuts.map(({ data }) => data)]) {
    for (const name of layerFileReferences(projectAudioLayers(project))) inUse.add(name);
    for (const name of [project.uploadedAudioFilename, project.vocalStemFilename, project.vocalStemMasterFilename]) if (name) inUse.add(name);
  }
  const freed = [];
  for (const name of candidates) {
    if (inUse.has(name)) continue;
    if (await deleteMusicTrack(name).catch((err) => {
      console.error(`❌ Audio layer file ${name} could not be removed: ${err.message}`);
      return false;
    })) freed.push(name);
  }
  if (freed.length) console.log(`🗑️ Removed ${freed.length} unused audio layer file(s) after editing ${projectId.slice(0, 8)}`);
  return freed;
}

/**
 * The layers of a project as stored, read before a PATCH that may drop some, so the files they owned can
 * be freed afterwards. Null when the patch does not touch the layers.
 */
export async function layersBeforePatch(projectId, patch) {
  if (!patch || !Object.hasOwn(patch, 'audioLayers')) return null;
  const stored = await getStoredProjectRecord(projectId);
  if (!stored) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  return projectAudioLayers(stored);
}

/** After a PATCH saved: free the files of the layers it dropped (`before` is layersBeforePatch's answer). */
export async function releaseAfterPatch(projectId, before) {
  if (!before) return;
  const kept = new Set(projectAudioLayers(await getStoredProjectRecord(projectId)).map((layer) => layer.id));
  const removed = before.filter((layer) => !kept.has(layer.id));
  if (removed.length) await releaseUnreferencedLayerFiles(projectId, removed);
}
