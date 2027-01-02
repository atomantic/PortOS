// Automatic code-render retirement is narrower than deleting a take on demand:
// only a locally produced, superseded code movie can be removed after a
// current verified replacement was selected. Source takes and saved cuts hold.
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { shotCodeVersionId } from '../../lib/musicVideo/musicVideoShotCode.js';
import { assertMediaKeysDeletable, readUsage } from '../mediaUsage.js';
import { requireProject } from './requireProject.js';
import { deleteAdmittedAssets } from './mediaPoolDelete.js';
import { isPoolDeletionReserved } from './mediaPoolWriteGuard.js';
import { isProjectRenderActive } from './render/renderActivityState.js';
import { segmentCleanupBusy } from './render/shotSegmentActivity.js';

const codeTake = take => take?.kind === 'video' && take.source === 'code' && take.provider === 'portos' && !!take.code?.version;
export const currentCodeReplacement = (scene, replacement) => codeTake(replacement)
  && scene?.videoHistoryId === replacement.assetId && shotCodeVersionId(scene.code) === replacement.code.version
  && scene.takes?.some(take => take.takeId === replacement.takeId && take.assetId === replacement.assetId);
export const supersededCodeTakes = (scene, replacement) => currentCodeReplacement(scene, replacement)
  ? (scene.takes || []).filter(take => codeTake(take) && take.takeId !== replacement.takeId && take.assetId !== replacement.assetId)
  : [];

async function canRetire(projectId, sceneId, take, replacement, stampCurrent) {
  if (isFileBackend() || isProjectRenderActive(projectId) || segmentCleanupBusy(projectId)) return false;
  const key = `video:${take.assetId}`;
  const project = await requireProject(projectId);
  const scene = project.scenes?.find(item => item.sceneId === sceneId);
  if (!supersededCodeTakes(scene, replacement).some(item => item.takeId === take.takeId && item.assetId === take.assetId)
    || !await stampCurrent(project, scene)) return false;
  const usage = await readUsage();
  if (usage.unreadFilmTitles.length || usage.unreadableTitles.length) return false;
  const href = `/music-video/${encodeURIComponent(projectId)}/scene/${encodeURIComponent(sceneId)}`;
  if ((usage.candidates?.[key] || []).some(ref => ref.source !== 'music-video' || ref.id !== projectId
    || ref.href !== href || ref.state !== 'replaced' || ref.by !== `video:${replacement.assetId}`)) return false;
  const [{ readHistorySnapshot }, { listCollections, musicVideoCollectionId }, { listJobs }] = await Promise.all([
    import('../videoGen/history.js'), import('../mediaCollections.js'), import('../mediaJobQueue/state.js'),
  ]);
  const [localId, history, collections] = await Promise.all([getInstanceId(), readHistorySnapshot(), listCollections()]);
  const entry = history.find(row => row.id === take.assetId);
  if (!localId || localId === UNKNOWN_INSTANCE_ID || !entry || entry.originInstanceId !== localId
    || entry.suppliedByInstanceId || entry.pendingDelete || entry.source !== 'upload'
    || (entry.thumbnail && entry.thumbnail !== entry.id + '.jpg')
    || entry.filename !== `${entry.id}.mp4` || !/^upload-[a-f0-9]{8}$/.test(entry.id)
    || history.some(other => other !== entry && (other.id === entry.id || other.filename?.toLowerCase() === entry.filename.toLowerCase()
      || (entry.thumbnail && other.thumbnail?.toLowerCase() === entry.thumbnail.toLowerCase())
      || other.upscaledFrom === entry.id || other.stitchedFrom?.includes?.(entry.id)))) return false;
  const keys = [key, 'video:' + entry.filename, 'image:' + entry.id + '.jpg',
    ...Array.from({ length: 9 }, (_, index) => 'image:' + entry.id + '-f' + (index + 1) + '.jpg')];
  if (keys.slice(1).some(alias => usage.candidates?.[alias]?.length)) return false;
  try { await assertMediaKeysDeletable(keys); }
  catch (error) { if (error.code === 'MEDIA_IN_USE') return false; throw error; }
  if (collections.some(collection => collection.id !== musicVideoCollectionId(projectId)
    && (collection.coverKey === key || collection.items?.some(item => item.kind === 'video' && item.ref === entry.id)))) return false;
  const active = JSON.stringify([...listJobs({ status: 'running' }), ...listJobs({ status: 'queued' })]);
  if (active.includes(entry.id) || active.includes(entry.filename)) return false;
  const fresh = await requireProject(projectId);
  const shot = fresh.scenes?.find(item => item.sceneId === sceneId);
  return supersededCodeTakes(shot, replacement).some(item => item.takeId === take.takeId && item.assetId === take.assetId)
    && await stampCurrent(fresh, shot);
}

/** The caller holds the shot-code file writer while checking the actual stamp;
 * project selection may change, so admit under the project writer and recheck
 * immediately before the existing safe local-only media deletion.
 */
export async function retireEarlierCodeRenders(projectId, scene, replacement, stampCurrent) {
  const candidates = supersededCodeTakes(scene, replacement);
  for (const take of candidates) {
    const canDelete = () => canRetire(projectId, scene.sceneId, take, replacement, stampCurrent);
    await deleteAdmittedAssets(async () => {
      if (isPoolDeletionReserved(`video:${take.assetId}`) || !await canDelete()) return [];
      return [{ kind: 'video', assetId: take.assetId }];
    }, { hereOnly: true, recheck: canDelete }).catch(error => {
      console.log(`⏭️ Music Video code: earlier generated clip retained (${error.code || 'RETIREMENT_FAILED'})`);
    });
  }
  return (await requireProject(projectId)).scenes.find(item => item.sceneId === scene.sceneId) || scene;
}
